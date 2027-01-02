/**
 * superagent design v4, PR-B: the vendored superagent engine composed inside the a2a host.
 *
 * The engine (upstream src/core, unchanged) owns the domain: Triggers, Threads, Evals, Decisions, Tickets with Mandates,
 * Assignments, Subscriptions, Replies. This host implements its ports for a2a:
 * - Repositories: {@link JsonRepositories} under the a2a home;
 * - Policy and SourceScope: {@link teamPolicy} / {@link teamScope} from the owner's team settings;
 * - Assessor: the router (upstream's main Session), a fixed local session the owner names, receives each candidate card
 *   in its own session and decides through the superagent_* host tools (see ./tools.ts) — never by free text;
 * - Outbox: workbench replies are stored on their Thread for the workbench to show; other Channels wait (later PRs);
 * - Executor: a placeholder in this PR — accepted tickets wait in `working / queued`; the A2A executor (fixed member
 *   pool, no new sessions) is PR-C.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host
 */
import { PI_PLATFORM, piCardText } from "../platforms/pi.js";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readObserverContext } from "./observer-context.js";
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { UserError, key, ticketStage, waitsForPerson } from "../upstream/dsh-superagent/src/core/index.js";
import { JsonRepositories } from "./store.js";
import { applyStateRetention } from "./state-retention-runner.js";
import { archivedTickets } from "./ticket-dirs.js";
import { reopenedNote, ThreadRoutedEngine } from "./thread-routing.js";
import { A2aSource } from "./a2a-source.js";
import { extendReplyRetry, failedReplyRetry, monotonicRetryTime, validReplyRetry, REPLY_RETRY_MAX_AGE_MS } from "./reply-backoff.js";
import { ProgressReceipts } from "./progress.js";
import { SplitBook } from "./split.js";
import { progressState } from "./progress.js";
import { TeamMcp } from "./team-mcp.js";
import { ANALYSIS_CAP, callTarget, credentialCallDigest, credentialSource, credentialTargetDigest, credentialVerdict, overCapPreview, withProgramCall, programLiterals, redactedPreview, sendsProtected } from "./credential-audit.js";
import { RosterReports } from "./roster.js";
import { MemberExecutor, runOf, transientError } from "./executor.js";
import { PiEvents } from "./pi-events.js";
import { ReviewRequests, reviewRoute } from "./review-requests.js";
import { unsettledText } from "./receipt-settlement.js";
import { approverCheck, fileCardLines, OutboundRequests, ownAddresses, OUTBOUND_APPROVE, OUTBOUND_DECLINE, withFileRefs, writeTicketNoteOnce } from "./outbound.js";
import { legacyOutboundApproval } from "./legacy-outbound-approval.js";
import { OutboundResults, RESULT_UNAVAILABLE } from "./outbound-results.js";
import { DENY_ALL, RESTRICTED_TURN_TEXT, ResultAudit, renderResultBody } from "./outbound-disclosure.js";
import { NarrowOutboundRecovery } from "./narrow-outbound.js";
import { RuleChanges, memberScope } from "./rule-changes.js";
import { consentPayloadHash } from "./consent-gate.js";
import { SettingsHistory } from "./settings-history.js";
import { hostPackageDriftDetail } from "./host-package-drift.js";
import { sessionLogHealthProblems } from "./session-log-health.js";
import { orphanSubprocessDetail } from "./orphan-subprocess.js";
import { recentScoreNotes } from "./recent-scores.js";
import { DeliverableBook, DeliveryLedgerFull, parseDeliverable } from "./deliverables.js";
import { HealthReminders, HEALTH_TICK_MS, HOLD_IGNORE_MS, HOLD_OTHER_MS, cleanName, problemText } from "./health-reminders.js";
import { selfCheckIdle } from "../idle-watch.js";
import { buildMemberToolsView, resolveExtraTools, unresolvedExtraToolHealth } from "./extra-tools.js";
import { DecisionPush, PUSH_TICK_MS } from "./decision-push.js";
import { namesOtherNumbers, namesTicket, speaksOfTicket } from "./report-subject.js";
import { QuestionGate, questionToken } from "./question-gate.js";
import { ACCESSES_KEPT, CREDENTIAL_FULL_BY, hostAcknowledged, DECISION_FILES_MAX, isCredentialSummary, DECISION_WITHDRAW_REASON_MAX, DecisionBook, decisionFiles, DECISION_NOTE_MAX, inputFor, needsInput, offersUnbind, OPEN_CARDS_MAX, UNBIND_OPTION, recommendedNeedsInput, oneClick, parseDecision, resolveOption, ticketCardId, withdrawerOf } from "./decisions.js";
import { BLUEPRINT_APPROVE, BLUEPRINT_DECLINE } from "./blueprint-card.js";
import { GITHUB_SOURCE, PrFollower, defaultGh, parsePullRequest } from "./pr-follow.js";
import { IssueSource } from "./github-issues.js";
import { ASSISTANT_PRESET, MEMBER_PRESET, MEMBER_WORK_PRESET, OBSERVER_PRESET, YGL_TREES, blockableTool, grantClass, grantableTool } from "./role-tools.js";
import { resolveActionIdentity } from "./action-identity.js";
import { credentialBindingFromIdentity, resolveCredentialBlockTarget } from "./tool-dispatch.js";
import { A2A_ROOT_TOOL_NAME, isRootGrantRefusedName } from "./tool-manifest.js";
import { CLI_HANDLE_RE } from "../../cli-deposit.js";
import { shortSessionId } from "../../session-short-id.js";
import { FollowupAcceptanceUnknown } from "../../followup-admission.js";
import { MEMBER_ACCEPT_REFUSAL } from "../../member-accept.js";
import { armAutoApprove, CREDENTIAL_ACK_MINUTES_DEFAULT, DEFAULT_SETTINGS, WORKBENCH_CLI, WORKBENCH_OWNER, OBSERVER_OPEN_MAX, PROMPT_MAX, memberActor, memberOfActor, observerActor, observerOfActor, parseSettings, parseStoredSettings, policyEffects, policyVersion, teamPolicy, teamScope } from "./policy.js";
import { hostAutoDecisionNote } from "./auto-decision.js";
import { authoredNote, noteAuthorOf, proxyName, proxyNotePrefix, proxyOfTrigger, proxySignature, stampNewNote } from "./note-author.js";
import { armAssistantScope } from "./assistant-scope.js";
import { ASSISTANT_EVENTS_BEAT_MS, AssistantEventRunner } from "./assistant-events-runner.js";
import { stampTeamGoal } from "./assistant-events.js";
import { evaluateTeamBalance } from "./assistant-balance.js";
import { evaluateScorecard } from "./assistant-scorecard.js";
import { assistantAuditMatch, assistantScopeCommands, projectAssistantCall, runAssistantUser, scopeActive, userCommandStatus } from "./assistant-user.js";
import { promptSeat } from "./assistant-session.js";
import { PromptIdempotency } from "../../user-sessions.js";
import { armObserverDecisionRule, isObserverAnswerReceipt, observerAnswerNote, observerCardView, observerOptions, observerRefusal, OBSERVER_DECISION_WINDOW_MS, OBSERVER_QUOTA_WINDOW_MS } from "./observer-decisions.js";
import { TicketFileHost } from "./ticket-file-host.js";
import { PEER_CHANNEL_APPROVE, PEER_CHANNEL_DECLINE, PEER_CHANNEL_LIFETIME, PeerChannelBook, peerGrantView, peerMessageId, peerObject, peerPayload, readPeerMessage, readPeerStatusQuery, verifyPeerStatus, validPeerGrantView } from "./peer-channel.js";
import { searchTeam } from "./search.js";
import { A2aReceipts, END_RECEIPT_GRACE_MS, END_RECEIPT_HORIZON_MS } from "./receipts.js";
export { END_RECEIPT_GRACE_MS } from "./receipts.js";
/** How long a declined tool request stays declined before the tool may be asked about again (design tool-requests T4). */
export const TOOL_ASK_AGAIN_MS = 24 * 3_600_000;
/** A text cut to `max` code units without leaving half a surrogate pair. */
function cutText(text, max) {
    const last = text.charCodeAt(max - 1);
    return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}
/** A ticket whose reports' summaries are cut to `max` characters; one with no longer summary comes back as it was. */
function shortSummaries(ticket, max) {
    if (!ticket.assignments.some(a => a.report !== undefined && a.report.summary.length > max))
        return ticket;
    return {
        ...ticket,
        assignments: ticket.assignments.map(a => a.report !== undefined && a.report.summary.length > max
            ? { ...a, report: { ...a.report, summary: cutText(a.report.summary, max), summaryTruncated: true } }
            : a),
    };
}
/**
 * Compact operational ticket summary (`summary=1`, #1088 Slice 2): omits bulky `mandate`, `inputs`, and historical
 * `assignments`, keeping counts and `latestAssignment` without mutating the stored ticket.
 */
function compactTicket(ticket, summaryMax) {
    const last = ticket.assignments.at(-1);
    const latestAssignment = last === undefined ? null : {
        id: last.id,
        state: last.state,
        createdAt: last.createdAt,
        ...(last.startedAt !== undefined ? { startedAt: last.startedAt } : {}),
        ...(last.endedAt !== undefined ? { endedAt: last.endedAt } : {}),
        ...(last.endedReason !== undefined ? { endedReason: last.endedReason } : {}),
        ...(last.report !== undefined ? {
            report: summaryMax !== undefined && last.report.summary.length > summaryMax
                ? { ...last.report, summary: cutText(last.report.summary, summaryMax), summaryTruncated: true }
                : last.report,
        } : {}),
    };
    return {
        id: ticket.id,
        title: ticket.title,
        createdAt: ticket.createdAt,
        updatedAt: ticket.updatedAt,
        ...(ticket.ended !== undefined ? { ended: ticket.ended } : {}),
        ...(ticket.attention !== undefined ? { attention: ticket.attention } : {}),
        priority: ticket.priority,
        stage: ticket.stage,
        assignmentCount: ticket.assignments.length,
        inputCount: ticket.inputs.length,
        undeliveredCount: ticket.undelivered.length,
        latestAssignment,
        summaryView: true,
    };
}
import { agentLedEnd, clip, presetRefusal, candidateCard, senderListEffect, YGL_WRITE, yglCardLines, yglRouterLine } from "./cards.js";
import { teamYglHome, teamYglProject, teamYglScope, YGL_UNKNOWN } from "./ygl-home.js";
import { NamedDispatch, WAIT, SWAP } from "./named-dispatch.js";
import { RootDispatch, childLabel, isChildTeam } from "./root-dispatch.js";
import { splitTeamRef } from "../../canvas-member.js";
import { unattended } from "../../unattended.js";
/** superagent-root-team R7: the rule a child team on this instance gets for its root's requests. */
function workbenchRequestError(body, thread) {
    if (body === '')
        return 'text is required';
    if (body.length > 20_000)
        return 'text is longer than 20000 characters';
    if (thread !== undefined && !/^wb-[0-9a-f-]{36}$/.test(thread))
        return 'thread must be a workbench thread id';
    return undefined;
}
const ROOT_RULE = 'root-dispatch';
/** A session's name for the market (roster, receipt `by`): without the ` (<id8>)` the host adds for the router's cards; the seat carries the handle. */
const plainName = (name) => name?.replace(/ \((?:import-)?[0-9a-f]{8}\)$/, '');
/** The id8 a `<zone>/<id8>` handle ends with: 8 hex, or `import-` and 8 hex for an imported session (#1554). */
const ID8_TAIL = /^(?:import-)?[0-9a-f]{8}$/i;
export * from "./cards.js";
/** How often due Evals are checked and undelivered candidates retried. */
export const PASS_MS = 5_000;
/** #1308: how often ended work older than the keep window is moved to the archive; boot runs it once first. */
export const STATE_RETENTION_TICK_MS = 60 * 60_000;
/** How many refusals the state keeps with their detail (the counts keep all). */
const REFUSALS_KEPT = 50;
/** How long a working ticket may go without any change before the health check names it (reliability R6). */
export const QUIET_MINUTES = 60;
/** #1438: minimum silence duration (minutes) before a loaded, idle member's running assignment may be ended as stale. */
export const STALE_ASSIGNMENT_SILENT_MINUTES = QUIET_MINUTES;
/** What a queued entry is reported as, given how long it has waited: a launch that has not happened within the quiet time is stalled. */
export function queueReason(reason, minutes) {
    return reason === 'launching' && minutes !== undefined && minutes >= QUIET_MINUTES ? 'launch-stalled' : reason;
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
export function queuedProblems(queued, since, titleOf, now) {
    const groups = new Map();
    for (const q of queued) {
        if (q.reason === 'paused')
            continue;
        const at = since(q);
        if (at === undefined)
            continue;
        const minutes = Math.floor((now - Date.parse(at)) / 60_000);
        if (!(minutes >= QUIET_MINUTES))
            continue;
        const reason = queueReason(q.reason, minutes);
        const key = `${reason}:${q.member ?? q.repo ?? ''}`;
        const seen = groups.get(key);
        if (seen === undefined)
            groups.set(key, { code: 'tickets-queued', reason, ...(q.member !== undefined ? { session: q.member } : {}), ...(q.repo !== undefined ? { repo: q.repo } : {}), count: 1, ticketId: q.ticketId, title: titleOf(q.ticketId), minutes });
        else {
            seen.count += 1;
            if (minutes > seen.minutes) {
                seen.minutes = minutes;
                seen.ticketId = q.ticketId;
                seen.title = titleOf(q.ticketId);
            }
        }
    }
    return [...groups.values()];
}
/** #1477: why a session of a host reached through a relay only is no member of a team: its tickets go straight to that host. */
const relayedMemberRefusal = (member) => `[superagent-team-canvas] ${member} is on a host reached through a relay only, and a relay carries no work for a team's members: link the two hosts straight, or keep it in another canvas`;
/** A remote member's refs that take tickets: those whose handle is not on the team's A2A bot list. */
export function workerRemotes(settings) {
    const bots = new Set(settings.bots.a2a.map(ref => ref.split('@')[0]));
    return settings.remoteMembers.map(r => r.ref).filter(ref => !bots.has(ref.split('@')[0]));
}
/** The credential-access audit: at most one owner card per session and kind in this long (pathless hits), and 24h per (session, kind, path) (#1241). */
export const CREDENTIAL_CARD_GAP_MS = 10 * 60_000;
/** #1296: how long a「知道了」on a credential card keeps the same key from raising a new one. */
export const CREDENTIAL_DEDUP_WINDOW_MS = 24 * 60 * 60_000;
export const CREDENTIAL_PATH_CARD_GAP_MS = 24 * 60 * 60_000;
/** #990: hard entry cap on each in-memory credential-audit dedup map/set after expired entries are swept (eviction by least-recently-written / 按最近写入淘汰). */
export const CREDENTIAL_DEDUP_MAX = 512;
/** #990: independent reminder cooldown (separate from the dedup maps) so a repeatedly evicted key reminds at most once per window. */
export const CREDENTIAL_REMIND_COOLDOWN_MS = CREDENTIAL_CARD_GAP_MS;
export const CREDENTIAL_REMIND_GUARD_MAX = 2048;
/** The credential-access card's two options that act (ticket 4351d67f), only on the owner's own choice. */
export const CREDENTIAL_STOP = '停掉这个会话的工单', CREDENTIAL_BLOCK = '在团队设置里禁用这个工具';
/** How long a credential card the host closed on a timeout stays on the panel, open to the owner's decision. */
export const AUTO_ACK_SHOWN_MS = 24 * 60 * 60_000;
const CREDENTIAL_HITS_KEPT = 100;
/**
 * #1474: how long a program's card covers the calls the program dispatches: the PTC runtime's default cap on a program's
 * run (600 s). A call that comes later is judged on its own, as before.
 */
export const CREDENTIAL_ROOT_KEPT_MS = 10 * 60_000;
/**
 * #1474: whether a program's card covers what one of its calls touches of `kind`: the program touched that kind too, and
 * where its card named the paths, the call touched only those.
 */
function rootCovers(root, kind, innerPaths) {
    if (!root.kinds.includes(kind))
        return false;
    const rootPaths = root.paths?.[kind];
    if (rootPaths === undefined || rootPaths.length === 0)
        return true;
    return innerPaths !== undefined && innerPaths.length > 0 && innerPaths.every(path => rootPaths.includes(path));
}
const CREDENTIAL_KIND_TEXT = { 'credential-file': '凭据类文件或目录', 'authorization-header': '带 Authorization 的请求', 'other-session': '别的会话的文件' };
/** Staffing changes (S1a): a team's confirmation card answers one of these. */
export const STAFFING_CONFIRM = '确认执行', STAFFING_REFUSE = '不执行';
/** Design M12: the choices on a `sender` card, for a request from a sender the team's bot list does not hold. */
export const SENDER_TAKE = '接这一单', SENDER_TAKE_LIST = '接这一单，并把发送方加进名单', SENDER_DECLINE = '不接';
/** M12 limits: open `sender` cards at a time, and how old a message may be to wait on one. */
export const SENDER_CARDS_MAX = 10, SENDER_HOLD_MAX_AGE_MS = 24 * 3_600_000;
/** Observer phase 1: how many intervention rows one read returns by default, and at most (the plugin's own cap). */
const INTERVENTIONS_READ_DEFAULT = 100, INTERVENTIONS_READ_MAX = 500;
/** #764 review: per target session, at most this many casts an hour, and one wake per this window. */
const CAST_PER_HOUR = 3, CAST_WAKE_MS = 15 * 60_000;
/** #902 S2: the observer's own cards kept per team, at most. */
const OBSERVER_CARDS_MAX = 50;
/** #902 S3: a trigger wakes one target at most once per TRIGGER_MS; a target holds at most RELEASES_MAX armed releases. */
const TRIGGER_MS = 30 * 60_000, RELEASES_MAX = 5, RELEASE_TICK_MS = 60_000;
/** #902 S3: a release's default and longest life, and how near and far an `at` time may be. */
const RELEASE_HOURS = 24, RELEASE_HOURS_MAX = 168, AT_MIN_MS = 5 * 60_000, AT_MAX_MS = 7 * 24 * 3_600_000;
/** Every string in a value, to look for a token in what an observer sent (a few levels deep, a bounded number of them). */
function stringsOf(value, depth = 0, out = []) {
    if (out.length > 200 || depth > 4)
        return out;
    if (typeof value === 'string')
        out.push(value);
    else if (Array.isArray(value))
        for (const item of value)
            stringsOf(item, depth + 1, out);
    else if (value !== null && typeof value === 'object')
        for (const item of Object.values(value))
            stringsOf(item, depth + 1, out);
    return out;
}
/** #1529: what the health row says is missing, by the reason `ptcGap` gives. */
const CODE_MODE_GAP_DETAIL = { 'no-scoped-api': 'no setRoot, setExecutor or presentAs' };
export class SuperagentHost {
    d;
    store;
    engine;
    outbox;
    settingsValue;
    settingsPath;
    /** Candidates waiting to reach the router, by evalId; delivered ones stay until the engine releases them. */
    candidates = new Map();
    /** Tickets whose member was already reminded once to record in ygl-trees before ready. */
    yglReminded = new Set();
    /** #1125 S2: in-memory fallback for acknowledged `card-notice:*` input IDs (primary ack is persisted on the notice input). */
    acknowledgedCardNotices = new Set();
    prs;
    /** GitHub issues as a source of requests (design github-issues). */
    issues;
    reviews;
    narrowOutbound;
    outbound;
    /** #881 v2: verified final results of outbound requests (status served; bodies kept, not served yet). */
    outboundResults;
    /** #881 v2: the delivery audit, written before any body leaves the store. */
    resultAudit;
    /** Proposals to change a rule set, each set's revision and last change (design D8–D10b). */
    ruleChanges;
    disposeTimer;
    healthTimer;
    retentionTimer;
    /** #931 R3a-2b: the assistant events beat. */
    eventsTimer;
    eventRunner;
    /** #902 S3: the release look (once a minute). */
    releaseTimer;
    /** The router's latest failed turn (its model refused: a quota, an outage), until it decides again. In memory only. */
    routerFailure;
    /** A split left out of team health is logged once per root and error, not on every look (review of #1534, round two). */
    conflictRowsLeftOut = new Set();
    /** The A2A executor (PR-C1): the owner's fixed member pool, one worker slot each. */
    executor;
    /** #983 one exact-receiver delivery shared by report and subsequent dispatch. */
    ticketFileHost;
    decisions;
    deliverables;
    /** The team's settings saves, for the team page's 设置 (each team keeps its own, with its state). */
    settingsHistory;
    /** The team's health reminders: one card per problem, taken back when it goes away (reliability R7). */
    healthReminders;
    /** R7b: questions that go to the observer first. */
    questionGate;
    /** The A2A Source (PR-B2b): the team's A2A address and its mailbox loop. */
    a2a;
    /** What the team owes A2A requesters (host/receipts.ts). */
    receipts;
    progress;
    /** docs/design/superagent-split.md: split parents and their children. */
    splits;
    /** docs/design/superagent-named-dispatch.md: seats, named dispatch and rework returns. */
    named;
    /** docs/design/superagent-root-team.md R2-R4: this team's child teams, when it is a root. */
    root;
    roster;
    /** T8: the router's and observer's decision cards to the market, on the roster's route. */
    decisionPush;
    pushTimer;
    /** Outbox messages being sent right now, so a pass never sends one twice at once. */
    sending = new Set();
    /** #1252: workbench replies a session or serving host already took: only recording `sent` may be retried, never the hand-over. */
    handedOver = new Set();
    started = false;
    /** Refusals at the team's edge by rule, and the latest ones (noteRefusal). */
    refusalCounts = new Map();
    refusalRecent = [];
    /** The credential-access audit's recent hits (kinds and a redacted preview, never what was read) and when each session last raised a card. */
    /** #825 review: the request a credential card filed back, by trigger id, and the session its ticket must not go to. */
    credentialExclusions = new Map();
    exclusionsPath;
    credentialHits = [];
    credentialCardAt = new Map();
    // In-memory only: host restart resets 24h path dedup (biases toward raising a fresh card rather than silently suppressing).
    credentialPathCard = new Map();
    /**
     * #1296: the newest「知道了」per repeat key, and what it suppresses. The key is session + tool + kinds + target digest;
     * a hit with the same key inside {@link CREDENTIAL_DEDUP_WINDOW_MS} tallies on the card it names instead of raising a
     * new one, and a「停掉」decision drops the entry. In-memory only, like the other audit dedup maps.
     */
    credentialRepeat = new Map();
    credentialStop = new Set();
    /** A call that sends outward raises a card of its own whatever a window holds: only the same call again within 10 minutes shares one. In memory only. */
    credentialOutCard = new Map();
    /**
     * #1474: what the audit made of a `run_code` call, by session and call id: the card that covers it and what that card
     * covers. The calls the program dispatches carry this id as their root and count once with it. In memory only, like the
     * other audit dedup maps.
     */
    credentialRootCard = new Map();
    /**
     * #1474: the card a credential source raised, by session, source and place (see credentialSource). Its accesses count on
     * that card for {@link CREDENTIAL_DEDUP_WINDOW_MS} from the raise. In memory only, like the other audit dedup maps.
     */
    credentialSourceCard = new Map();
    /** #990: separate per-key reminder cooldown so repeated eviction from the dedup maps cannot cause unbounded re-reminders inside {@link CREDENTIAL_REMIND_COOLDOWN_MS}. */
    credentialRemindCooldown = new Map();
    /** docs/design/superagent-team-mcp.md M1–M3: the team's MCP servers, their tokens in this process's memory only. */
    mcp;
    constructor(d) {
        this.d = d;
        const dir = this.stateDir = d.stateDir ?? join(d.home, 'superagent');
        this.peerChannels = new PeerChannelBook(join(dir, 'peer-channels.json'));
        this.ticketFileHost = new TicketFileHost({
            path: join(dir, 'ticket-files.json'), channel: d.ticketFileChannel, peers: this.peerChannels,
            sync: () => this.syncPeerBindings(), on: () => !this.settingsValue.paused && this.store.loadError === undefined, team: () => this.peerTeam(), now: () => Date.parse(this.now()),
            local: id => this.settings.members.includes(id) && this.roleOf(id) !== undefined && this.roleOf(id) !== 'router' && this.settings.serves?.members.includes(id) !== true && this.peerRemote(id) === undefined,
            reporter: id => this.roleOf(id) === 'member',
            resolve: value => this.resolvePeer(value), assignment: (member, ticket) => this.peerAssignment(member, ticket),
            workspace: (id, ticket) => this.executor.workspaceFor(id, ticket), cwd: id => d.workspaceOf?.(id), repo: ticket => this.executor.repoOfTicket(ticket),
            receipt: (ticket, assignment) => this.store.tickets.get(ticket)?.assignments.find(a => a.id === assignment)?.report,
            report: (member, report, ticket, pull, run) => this.report(member, report, ticket, pull, run), assign: (ticket, member) => this.assignTicket(ticket, member),
            notify: (member, text) => { const out = d.deliverToSession(member, text); return typeof out === 'boolean' ? out : out.ok; },
        });
        this.settingsPath = join(dir, 'settings.json');
        this.settingsValue = this.loadSettings();
        this.store = new JsonRepositories(join(dir, 'state.json'));
        this.deliverables = new DeliverableBook(join(dir, 'deliverables.json'), () => this.now(), d.decisionTeamId || 'primary');
        this.exclusionsPath = join(dir, 'credential-exclusions.json');
        try {
            const raw = JSON.parse(readFileSync(this.exclusionsPath, 'utf8'));
            if (raw !== null && typeof raw === 'object' && !Array.isArray(raw))
                for (const [trigger, session] of Object.entries(raw))
                    if (typeof session === 'string')
                        this.credentialExclusions.set(trigger, session);
        }
        catch { /* none yet */ }
        const assessor = {
            request: candidate => { this.candidates.set(candidate.evalId, { candidate, delivered: false }); queueMicrotask(() => { unattended(d.logger, 'superagent: handing the router a card', () => { this.flushCandidates(); }); }); },
            release: evalId => { this.candidates.delete(evalId); },
        };
        this.splits = new SplitBook(join(dir, 'split.json'));
        const executor = this.executor = new MemberExecutor({
            path: join(dir, 'executor.json'), members: () => this.pool(),
            held: ticketId => this.splitHeld(ticketId) || this.named.held(ticketId),
            repoOf: member => this.settingsValue.repos[member],
            // #1565: what a loaded member's seat takes in ahead of a new card. A running seat: its next-turn queue (an Input card
            // goes only there; a steered message is taken in this turn). An idle one: nothing, since the card wakes it and it takes
            // its queue in order (review of #1577, B1). A seat in maintenance (a /compact, or while it loads) reads idle
            // too, but its wake waits until that ends: each Input that comes meanwhile goes out as its own card, all taken in
            // after, none lost (review of #1577, round two).
            queuedFor: member => { const waiting = this.d.seatQueues?.(member); return waiting === undefined ? undefined : this.d.sessionBusy?.(member) === false ? 0 : waiting.queued; },
            excluded: ticketId => this.credentialExcluded(ticketId),
            accepting: (member, ticketId) => this.memberAccepting(member) || this.executor.ownerDesignated(ticketId, member) || this.executor.continuingAfterRestart(ticketId, member),
            acceptingInput: (member, input) => this.memberAccepting(member) || this.allowedClosedInput(input),
            memberNotes: (member, ticket) => [...this.memberNotes(member, ticket), ...this.ticketFileHost.files.assignmentLines(ticket.id, member)],
            deliver: (member, text, kind, ticketId, run) => this.deliverToMember(member, text, kind, ticketId, run), engine: () => this.engine, noteAs: (ticketId, text, author) => { this.noteAs(ticketId, text, author); },
            redispatch: (ticketId, assignmentId) => { this.redispatchUnbound(ticketId, assignmentId); },
            paused: () => this.settingsValue.paused,
            ready: () => this.yglReady(),
            cancelTurn: member => this.d.cancelTurn?.(member) === true,
            stopped: member => this.d.memberTurn?.(member)?.stopped === true,
            reportFor: (ticketId, member, state, summary) => { this.engine.report(ticketId, { state, summary: clip(summary, 2_000) }); this.relayReport(ticketId, state, summary); this.pass(); void member; },
            ticket: id => this.store.tickets.get(id), trigger: id => this.store.triggers.get(id), logger: d.logger,
            prepare: () => this.settingsValue.prepare, workspaceOf: member => this.d.workspaceOf?.(member), team: d.decisionTeamId ?? '', maxConcurrent: () => this.settingsValue.maxConcurrent ?? 0, capacity: member => this.childSlots(member) ?? 1, outlivesRestart: isChildTeam,
            resolveSuccessor: member => this.named?.successorOf(member),
            hasA2aRoot: member => this.d.hasTool?.(member, A2A_ROOT_TOOL_NAME) === true,
            sessionLoaded: member => this.isMemberSessionLoaded(member),
            cold: member => !this.hasRuntime(member) || this.d.waking?.(member) === true,
            waking: member => this.d.waking?.(member) === true,
            wake: member => { this.d.wake?.(member); },
            ...(d.runPrepare !== undefined ? { runPrepare: d.runPrepare } : {}),
        });
        const outbox = this.outbox = {
            send: message => {
                if (this.store.messages.get(message.id) !== undefined)
                    return;
                // #1019: human/CLI workbench replies have no target session and are sent once stored; member/observer requests stay
                // pending until actually delivered to the requesting session (local or remote).
                const immediate = message.channel.source === 'workbench' && this.workbenchProposerOf(message) === undefined;
                this.store.messages.save({ message, status: immediate ? 'sent' : 'pending', queuedAt: this.now(), ...(immediate ? { sentAt: this.now() } : {}) });
            },
            status: id => this.store.messages.get(id)?.status,
            withdraw: id => {
                const row = this.store.messages.get(id);
                if (row === undefined || row.status !== 'pending')
                    return;
                this.store.messages.save({ ...row, status: 'dropped', droppedAt: this.now(), reason: 'withdrawn' });
            },
        };
        this.a2a = new A2aSource({
            dir, homeUrl: () => d.homeUrl?.(), apiKey: () => d.apiKey?.(), claimAudience: () => d.claimAudience?.(), declares: () => { try {
                return this.childTeams().length > 0 ? ['progressReceipts', 'directedSeats', 'reworkReturns'] : [];
            }
            catch {
                return [];
            } }, enabled: () => this.settingsValue.sources.a2a,
            receive: trigger => {
                const t = trigger;
                this.reviews.received(t);
                this.outbound.received(t);
                if (typeof t.meta.receiptFor === 'string') {
                    for (const p of this.outbound.unsettledProblems())
                        if (p.task === t.meta.receiptFor)
                            this.settledInLedger(p.task, p.ledgerClosed, closed => this.outbound.setLedgerClosed(p.card, closed));
                    for (const p of this.reviews.unsettledProblems())
                        if (p.task === t.meta.receiptFor)
                            this.settledInLedger(p.task, p.ledgerClosed, closed => this.reviews.setLedgerClosed(p.thread, closed));
                }
                this.root.received(t);
                const result = this.engine.receive(t);
                queueMicrotask(() => this.pass());
                return result;
            },
            ticket: id => this.store.tickets.get(id),
            resultPending: (ticketId, task) => this.resultPending(ticketId, task),
            seatOf: ticketId => this.seatOf(ticketId),
            choicesOf: ticketId => this.choicesOf(ticketId),
            artifactsOf: (id, messageId) => this.deliveryArtifacts(id, messageId),
            splitOf: ticketId => this.splitView(ticketId),
            logger: d.logger, ...(d.runCli !== undefined ? { run: d.runCli } : {}), ...(d.teamSend !== undefined ? { teamSend: d.teamSend } : {}), ...(d.a2aPollSeconds !== undefined ? { pollSeconds: d.a2aPollSeconds } : {}),
        });
        this.roster = new RosterReports({
            team: () => {
                const s = this.settings;
                if (s.canvas === undefined)
                    return undefined;
                const teamLabel = d.canvasLabel?.(s.canvas);
                return { canvas: s.canvas, teamLabel, router: s.router, members: s.members.filter(id => !s.observers.includes(id)), observers: s.observers };
            },
            remotes: canvas => (d.canvasTeam?.(canvas)?.remote ?? []).map(r => r.ref),
            declares: (ref, capability) => d.memberDeclares?.(ref, capability) === true,
            send: async (ref, text, taskId) => { if (d.rosterSend === undefined)
                throw new Error('no roster send on this host'); await d.rosterSend(ref, text, taskId); },
            handleOf: id => d.handleOf?.(id) ?? id, nameOf: id => cleanName(plainName(d.sessionName?.(id))), online: id => d.sessionLoaded?.(id) ?? false, seatIdOf: id => this.named.seatIdOf(id),
            loadOf: id => this.executor.loadOf(id), hostFingerprint: () => d.hostFingerprint?.(), warm: () => d.warmPeerCards?.(), nowMs: () => Date.parse(this.now()), logger: d.logger,
        });
        // T8 step 1: the roster's recipients, transport and canvas address; the outbox is kept across restarts.
        const pushPath = join(dir, 'decision-push.json');
        this.decisionPush = new DecisionPush({
            on: () => this.settingsValue.decisionPush === true,
            holds: cardId => this.decisions?.get(cardId) !== undefined,
            cardOf: cardId => this.decisions?.get(cardId),
            team: () => { const s = this.settings; if (s.canvas === undefined)
                return undefined; const router = s.router ?? s.members[0]; const zone = router === undefined ? undefined : (d.handleOf?.(router) ?? router).split('/')[0]; return zone === undefined || zone === '' ? undefined : { canvas: s.canvas, address: `${zone}/canvas/${s.canvas}` }; },
            remotes: canvas => (d.canvasTeam?.(canvas)?.remote ?? []).map(r => r.ref),
            declares: (ref, capability) => d.memberDeclares?.(ref, capability) === true,
            send: async (ref, text, taskId) => { if (d.rosterSend === undefined)
                throw new Error('no roster send on this host'); await d.rosterSend(ref, text, taskId); },
            hostFingerprint: () => d.hostFingerprint?.(),
            // #1147: a card raised by a personal-assistant seat carries that seat's stable id; syncSeats mints one for a seat that has none yet.
            assistantSeatId: by => { if (!this.isAssistant(by))
                return undefined; this.named.syncSeats(); return this.named.seatIdOf(by); },
            load: () => { try {
                return existsSync(pushPath) ? JSON.parse(readFileSync(pushPath, 'utf8')) : undefined;
            }
            catch {
                return undefined;
            } },
            save: kept => { mkdirSync(dir, { recursive: true }); const tmp = `${pushPath}.tmp-${randomUUID()}`; writeFileSync(tmp, JSON.stringify(kept), { mode: 0o600 }); renameSync(tmp, pushPath); },
            nowMs: () => Date.parse(this.now()), logger: d.logger,
        });
        const progressPath = join(dir, 'progress.json');
        this.progress = new ProgressReceipts({
            store: this.store, a2a: this.a2a, on: () => this.settingsValue.sources.a2a && this.settingsValue.progressOff !== true, nowMs: () => Date.parse(this.now()),
            seatOf: ticketId => this.seatOf(ticketId), queueAhead: ticketId => this.executor.queueAhead(ticketId), answered: task => this.a2a.answered(task),
            parentOf: ticketId => this.splits.parentOf(ticketId), splitView: ticketId => this.splitView(ticketId),
            load: () => { try {
                return existsSync(progressPath) ? JSON.parse(readFileSync(progressPath, 'utf8')) : undefined;
            }
            catch {
                return undefined;
            } },
            save: value => { try {
                mkdirSync(dir, { recursive: true });
                const tmp = `${progressPath}.tmp-${randomUUID()}`;
                writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
                renameSync(tmp, progressPath);
            }
            catch (error) {
                d.logger.warn('superagent: progress state not saved: %s', String(error));
            } },
            logger: d.logger,
        });
        this.receipts = new A2aReceipts({ store: this.store, a2a: this.a2a, a2aOn: () => this.settingsValue.sources.a2a, now: () => this.now(), seatOf: ticketId => this.seatOf(ticketId),
            parentOf: ticketId => this.splits.parentOf(ticketId), splitView: ticketId => this.splitView(ticketId), senderHold: triggerId => this.senderHold(triggerId), ...(d.receiptLedger !== undefined ? { ledger: d.receiptLedger } : {}), logger: d.logger });
        this.prs = new PrFollower({
            path: join(dir, 'pr-follow.json'), tickets: () => this.store.tickets.where(t => !t.ended && (t.follows ?? []).some(f => !f.closed)), engine: () => this.engine, gh: d.gh ?? defaultGh,
            allowed: () => this.settingsValue.allowed.github, paused: () => this.settingsValue.paused, logger: d.logger,
            onOpen: (thread, head, url, ticketId) => this.reviews.opened(thread, head, url, ticketId),
            onPullObserved: obs => this.executor.recordHostPrObservation({ ...obs, observedAt: obs.at }),
        });
        this.issues = new IssueSource({
            path: join(dir, 'github-issues.json'), engine: () => this.engine, gh: d.gh ?? defaultGh, logger: d.logger,
            settings: () => ({ on: this.settingsValue.sources.github === true, intake: this.settingsValue.github }),
            allowed: () => this.settingsValue.allowed.github ?? [], paused: () => this.settingsValue.paused,
        });
        this.ruleChanges = new RuleChanges(join(dir, 'rule-changes.json'));
        this.settingsHistory = new SettingsHistory(join(dir, 'settings-history.json'));
        // The book prunes decided cards by age: on the host's clock, the one the cards are stamped with (a real clock here would
        // drop a card the host decided "just now" whenever the two disagree, e.g. a host or test with an injected clock).
        this.decisions = new DecisionBook(join(dir, 'decisions.json'), ticketId => { const ticket = this.store.tickets.get(ticketId); return ticket !== undefined && ticket.ended === undefined; }, () => Date.parse(this.now()), this.settingsValue.observerDecides?.armedAt !== undefined);
        // T8: the book tells the push when a card is raised, decided or dropped (router and observer cards go to the market).
        this.decisions.onChange = (event, card) => { this.decisionPush?.noted(event, card); };
        this.healthReminders = new HealthReminders((question, key, at) => { const out = this.decisions.propose({ source: 'health', by: 'health', question, reason: key, at, spec: { level: 'P2', options: ['去处理', '先忽略 24 小时'], recommended: '去处理' } }); return out.ok ? out.id : undefined; }, cardId => this.decisions.withdraw(cardId), () => this.decisions.open().filter(card => card.source === 'health' && card.orphanStop === undefined).map(card => ({ id: card.id, ...(card.reason !== undefined ? { reason: card.reason } : {}) })), () => this.now(), 
        // R7a (workbench-market 18 §八): a loaded observer the problem is not about sees it first.
        { pick: problem => this.settings.observers.find(id => id !== problem.session && (d.sessionLoaded?.(id) ?? true)),
            tell: (observer, text) => { const out = d.deliverToSession(observer, text); return typeof out === 'boolean' ? out : out.ok; },
            // #754 review: the observer's hour survives a restart (written whole, then renamed into place).
            persist: { load: () => { const path = join(dir, 'observer-health.json'); return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : []; },
                save: rows => { const path = join(dir, 'observer-health.json'), temporary = `${path}.tmp-${String(process.pid)}`; mkdirSync(dir, { recursive: true }); writeFileSync(temporary, JSON.stringify(rows), { mode: 0o600 }); renameSync(temporary, path); } } }, 
        // #1022: deduplicate unchanged `receipt-unsettled` alerts across timer ticks and restarts; record duplicates without re-delivering.
        { persist: { load: () => { const path = join(dir, 'health-dedup.json'); return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : []; },
                save: rows => { const path = join(dir, 'health-dedup.json'), temporary = `${path}.tmp-${String(process.pid)}`; mkdirSync(dir, { recursive: true }); writeFileSync(temporary, JSON.stringify(rows), { mode: 0o600 }); renameSync(temporary, path); } },
            onDuplicate: row => { d.logger.info('superagent: duplicate health alert suppressed (%s, duplicates=%d)', row.dedupKey, row.duplicates); } }, 
        // #1410: persist decided/observer-acted health holds (e.g. 先忽略 24 小时) across host restarts; bootstrap once from recent decided health cards on upgrade and write atomically right away.
        { persist: (() => {
                const saveHolds = (rows) => {
                    const path = join(dir, 'health-holds.json'), temporary = `${path}.tmp-${String(process.pid)}`;
                    mkdirSync(dir, { recursive: true });
                    writeFileSync(temporary, JSON.stringify(rows), { mode: 0o600 });
                    renameSync(temporary, path);
                };
                return {
                    load: () => {
                        const path = join(dir, 'health-holds.json');
                        if (existsSync(path))
                            return JSON.parse(readFileSync(path, 'utf8'));
                        const nowMs = Date.parse(this.now());
                        const byKey = new Map();
                        for (const card of this.decisions.list()) {
                            if (card.source !== 'health' || card.by !== 'health' || card.reason === undefined || card.decided === undefined)
                                continue;
                            const atMs = Date.parse(card.decided.at);
                            if (!Number.isFinite(atMs))
                                continue;
                            const picked = card.decided.option !== undefined && card.options[card.decided.option] !== undefined ? card.options[card.decided.option] : card.decided.text;
                            const until = atMs + (picked.includes('忽略') ? HOLD_IGNORE_MS : HOLD_OTHER_MS);
                            if (Number.isFinite(nowMs) && until <= nowMs)
                                continue;
                            const prev = byKey.get(card.reason);
                            if (prev === undefined || until > prev)
                                byKey.set(card.reason, until);
                        }
                        const rows = [...byKey].map(([key, until]) => ({ key, until }));
                        if (rows.length > 0) {
                            try {
                                saveHolds(rows);
                            }
                            catch { /* memory still holds them */ }
                        }
                        return rows;
                    },
                    save: saveHolds,
                };
            })() });
        // R7b (workbench-market 18, #880): a member's question goes to the team's loaded observer first.
        this.questionGate = new QuestionGate({
            pick: reporter => this.settings.observers.find(id => id !== reporter && (d.sessionLoaded?.(id) ?? true)),
            loaded: id => d.sessionLoaded?.(id) ?? true,
            tell: (observer, text) => { const out = d.deliverToSession(observer, text); return typeof out === 'boolean' ? out : out.ok; },
            persist: { load: () => { const path = join(dir, 'observer-questions.json'); return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined; },
                save: kept => { const path = join(dir, 'observer-questions.json'), temporary = `${path}.tmp-${String(process.pid)}`; mkdirSync(dir, { recursive: true }); writeFileSync(temporary, JSON.stringify(kept), { mode: 0o600 }); renameSync(temporary, path); } },
        });
        this.resultAudit = new ResultAudit({ path: join(dir, 'outbound-result-audit.json'), now: () => Date.parse(this.now()), logger: d.logger });
        this.outboundResults = new OutboundResults({ indexPath: join(dir, 'outbound-results.json'), bodyPath: join(dir, 'outbound-bodies.json'), now: () => Date.parse(this.now()), logger: d.logger });
        this.outbound = new OutboundRequests({ path: join(dir, 'outbound.json'), result: credential => { this.outboundResults.register(credential); }, ask: (address, text, task, sender) => this.a2a.askApproved(address, text, task, sender),
            sender: create => create ? this.a2a.ensureIdentity() : Promise.resolve(this.a2a.address ?? ''), approval: record => this.outboundApproval(record),
            grantFiles: record => this.d.grantFiles?.(record.by, record.files ?? [], this.settings.canvas ?? '', record.address.replace(/@[0-9a-f]{8}$/, '')) ?? { ok: false, error: 'this host cannot grant files' },
            revokeFiles: record => this.d.revokeFiles?.(record.by, record.files ?? [], this.settings.canvas ?? '', record.address.replace(/@[0-9a-f]{8}$/, '')),
            narrowReceipt: (binding, caller, message) => this.d.narrowRecovery?.receipt(binding, caller, message) === true,
            narrowNote: (ticketId, text) => { try {
                const ticket = this.store.tickets.get(ticketId);
                if (!ticket || ticket.ended)
                    return false;
                if (!ticket.inputs.some(input => input.kind === 'note' && input.text === text))
                    this.noteAs(ticketId, text, 'host');
                return true;
            }
            catch {
                return false;
            } },
            query: async (record, attempt) => d.outboundOutcome?.({ sender: attempt.sender, task: attempt.task, address: record.address, message: record.approval.message }) ?? { delivery: 'unknown' }, logger: d.logger, now: () => this.now(),
            // Only a note actually added wakes another pass: one already in the ticket must not, or a checkpoint that keeps failing
            // to save would wake pass after pass without end (#882 review B1).
            noteOnce: (ticketId, text) => { let added = false; const result = writeTicketNoteOnce(this.store.tickets.get(ticketId), text, t => { this.noteAs(ticketId, t, 'host'); added = true; }); if (added)
                queueMicrotask(() => { this.pass(); }); return result; },
            note: (ticketId, text) => { try {
                this.noteAs(ticketId, text, 'host');
                this.pass();
            }
            catch (error) {
                this.d.logger.warn('superagent: outbound note on %s lost: %s', ticketId, String(error));
            } } });
        this.narrowOutbound = new NarrowOutboundRecovery({ outbound: this.outbound, now: () => Date.parse(this.now()),
            approval: record => { if (!this.settingsValue.sources.a2a || this.settingsValue.paused)
                return undefined; const t = this.store.tickets.get(record.ticketId); return t && !t.ended ? legacyOutboundApproval(record, this.decisions.retainedForRecovery(record.card), this.settingsValue.canvas ?? '', Date.parse(this.now())) : undefined; },
            identity: () => this.d.narrowRecovery?.identity(this.a2a.address ?? ''),
            proposal: binding => { if (!this.d.narrowRecovery)
                throw Error('narrow recovery unavailable'); return this.d.narrowRecovery.proposal(binding); },
            transport: (permit, mode, current) => { if (!this.d.narrowRecovery)
                throw Error('narrow recovery unavailable'); return this.d.narrowRecovery.transport(permit, mode, current); } });
        this.reviews = new ReviewRequests({
            path: join(dir, 'reviews.json'), reviewer: () => this.settingsValue.reviewer, logger: d.logger,
            // #877 (owner decision 2026-11-24): review requests carry a task id recorded before the send, from the team identity.
            ...reviewRoute(this.a2a),
            note: (ticketId, text) => { try {
                this.noteAs(ticketId, text, 'host');
                this.pass();
            }
            catch (error) {
                this.d.logger.warn('superagent: review verdict of %s not noted: %s', ticketId, String(error));
            } },
        });
        this.engine = new ThreadRoutedEngine({
            repo: this.store,
            // #1519: a split's part request is the host's copy of its parent's request, so the owner's take of that request covers it.
            policy: () => teamPolicy(this.settings, { taken: triggerId => this.senderChoice(this.splitOriginOf(triggerId) ?? triggerId) === 'taken' }),
            scope: teamScope(() => this.settingsValue),
            assessor, executor, outbox,
            // P2 light path: decided inside the intake's unit of work, before any pass can hand the message to the router.
            emit: event => {
                if (event.type === 'ticket.ended') {
                    if (event.data.ticketId === this.explicitStoppedReasonFor && event.data.by === 'human' && event.data.outcome === 'stopped') {
                        // The pinned core omits reasons equal to the outcome. Restore the explicit reason inside its unit of work.
                        const ticket = this.store.tickets.get(event.data.ticketId);
                        if (ticket?.ended !== undefined) {
                            ticket.ended = { ...ticket.ended, reason: 'stopped' };
                            this.store.tickets.save(ticket);
                            event.data.reason = 'stopped';
                        }
                    }
                    // #990: reclaim per-ticket bounded-set entries immediately when a ticket ends so excess above BOUNDED_SET_CAP
                    // converges without waiting for another write.
                    this.reclaimTicketBoundedSets(event.data.ticketId);
                    return;
                }
                if (event.type === 'ticket.resumed') {
                    this.noteReopened(event.data);
                    return;
                }
                if (event.type !== 'trigger.received')
                    return;
                const id = event.data.triggerId;
                if (!this.named.rework(id))
                    this.lightPath(id);
            },
            ...(d.now !== undefined ? { now: d.now } : {}),
        }, this.store);
        this.root = new RootDispatch({
            path: join(dir, 'root.json'), now: () => this.now(), logger: d.logger,
            route: (address, text, context) => this.a2a.routeAs(address, text, context),
            progress: (ticketId, summary) => { try {
                this.engine.report(ticketId, { state: 'progress', summary: clip(summary, 2_000) });
                this.pass();
            }
            catch (error) {
                this.d.logger.warn('superagent: child progress on %s not recorded: %s', ticketId, String(error));
            } },
            forwarded: ticketId => { try {
                this.engine.report(ticketId, { state: 'progress', summary: '答复已转给子团队', question: null });
            }
            catch (error) {
                this.d.logger.warn('superagent: question on %s not cleared: %s', ticketId, String(error));
            } },
            report: (ticketId, child, state, summary) => { this.engine.report(ticketId, { state, summary: clip(summary, 2_000) }); this.relayReport(ticketId, state, summary); this.pass(); void child; },
            ask: (ticketId, child, question, options, recommended) => {
                this.engine.report(ticketId, { state: 'waiting', summary: clip(question, 2_000), question });
                if (options.length > 0)
                    this.decisions.forTicket({ ticketId, by: child, question, spec: { level: 'P1', options: [...options], recommended: recommended ?? '' }, at: this.now() });
                try {
                    this.engine.reply({ purpose: 'attention', ticketId, question, text: question });
                }
                catch (error) {
                    this.d.logger.warn('superagent: a child team\'s question on %s not relayed: %s', ticketId, String(error));
                }
                this.relayReport(ticketId, 'waiting', question);
                this.pass();
            },
        });
        // The market's MCP, called for members with one-hour seat tokens exchanged under the node key (owner 2026-11-13). The tool
        // list is read as one of the team's member seats.
        this.mcp = new TeamMcp({ servers: () => this.settingsValue.mcp ?? [], now: () => this.now(), toolsChanged: () => this.d.mcpToolsChanged?.(),
            catalogSeat: () => this.settings.members.map(id => this.named.seatIdOf(id)).find((seat) => seat !== undefined),
            ...(d.seatSigner !== undefined ? { signer: d.seatSigner } : {}), ...(d.seatTokenFetch !== undefined ? { tokenFetch: d.seatTokenFetch } : {}),
            ...(d.mcpTransport !== undefined ? { transport: d.mcpTransport } : {}) });
        this.named = new NamedDispatch({
            path: join(dir, 'seats.json'), engine: this.engine, ticket: id => this.store.tickets.get(id), tickets: () => this.store.tickets.list(),
            trigger: id => this.store.triggers.get(id), pool: () => this.pool(), identityPool: () => [...this.pool(), ...this.settings.observers, ...this.assistants()], router: () => this.settingsValue.router,
            loaded: member => member.includes('@') || (d.sessionLoaded?.(member) ?? true),
            resolveMember: value => this.resolveMember(value), memberName: member => this.displayName(member),
            declares: (caller, capability) => d.callerDeclares?.(caller, capability) === true,
            setMember: (ticketId, member) => this.executor.setMember(ticketId, member), clearMember: ticketId => this.executor.clearMember(ticketId),
            onSeatMoved: (previousMember, nextMember) => this.executor.remapMember(previousMember, nextMember),
            lastMemberOf: ticketId => this.executor.lastMemberOf(ticketId),
            fileQuestion: (ticketId, question) => this.decisions.forTicket({ ticketId, by: 'host', question, spec: { level: 'P1', options: [WAIT, SWAP], recommended: WAIT }, at: this.now() }),
            profiled: () => this.membersProfiled(), tellRouter: text => { const router = this.settingsValue.router; if (router !== undefined && router !== '')
                this.d.deliverToSession(router, `${text}\n${this.memberListLine()}`); },
            now: () => this.now(), logger: d.logger,
        });
        try {
            this.recoverDeliveries();
        }
        catch {
            d.logger.warn('superagent: delivery intents await storage recovery');
        }
    }
    now() { return this.d.now?.() ?? new Date().toISOString(); }
    loadSettings() {
        if (!existsSync(this.settingsPath))
            return DEFAULT_SETTINGS;
        try {
            const parsed = parseStoredSettings(JSON.parse(readFileSync(this.settingsPath, 'utf8')));
            if (parsed.ok)
                return parsed.settings;
            this.d.logger.warn('superagent: settings invalid (%s); using defaults with every Source off', parsed.error);
        }
        catch (error) {
            this.d.logger.warn('superagent: settings unreadable (%s); using defaults with every Source off', String(error));
        }
        // An unreadable file never widens anything: no Source listens until the owner saves settings again.
        return { ...DEFAULT_SETTINGS, sources: { workbench: false, a2a: false } };
    }
    /** Start the evaluation pass and re-request every candidate a restart left undelivered. */
    start() {
        this.decisions.resume();
        if (this.store.loadError !== undefined) {
            this.d.logger.warn('superagent: %s', this.store.loadError);
            return;
        }
        for (const thread of this.store.threads.active()) {
            const evaluation = thread.evaluating;
            const first = evaluation?.triggerIds[0];
            if (evaluation === undefined || first === undefined)
                continue;
            const candidate = this.engine.candidate(first);
            if (candidate !== undefined)
                this.candidates.set(candidate.evalId, { candidate, delivered: evaluation.delivered !== undefined });
        }
        // Upstream's restart rule: Assignments that were running restart with a recovery note; pending ones launch again.
        this.executor.recover();
        // #965 T08 Rule B / #1438 recovery: align any committed supersede or stale-assignment records before orphaned-running reconciliation or ticket scheduling.
        const supersedeRecovery = this.reconcilePendingSupersedes({ launchPending: false });
        const staleRecovery = this.reconcilePendingStaleAssignments({ launchPending: false });
        if (!this.executor.hasPendingReconcile()) {
            // #1051: reconcile persisted open `running` assignments that lost their executor binding across restart
            // (either rebind to the known eligible member, or mark deliveryFailed + note so retry can immediately recover).
            this.reconcileOrphanedRunningAssignments();
            for (const ticket of this.store.tickets.open()) {
                const latest = ticket.assignments.at(-1);
                if (latest !== undefined && latest.state === 'pending' && this.executor.list().every(b => b.assignmentId !== latest.id)) {
                    if (staleRecovery.unloadedMembers.length > 0)
                        this.executor.enqueueWaiting(ticket, latest);
                    else
                        this.executor.start(ticket, latest);
                }
            }
            if (supersedeRecovery.reconciled > 0 || staleRecovery.reconciled > 0) {
                const skip = new Set(staleRecovery.unloadedMembers);
                this.executor.launch(skip.size > 0 ? { skipMembers: skip } : undefined);
            }
        }
        this.ensureYglProject();
        this.disposeTimer = this.d.interval(() => this.pass(), PASS_MS);
        // #1308: the state document has a ceiling. What ended before the keep window was archived and removed at boot (above);
        // this keeps it bounded while the host runs. A failed run logs and leaves the document as it is.
        this.stateRetentionTick();
        this.retentionTimer = this.d.interval(() => this.stateRetentionTick(), STATE_RETENTION_TICK_MS);
        // #931 R3a-2b: a beat a minute; it does nothing unless the owner has turned assistantEvents on.
        this.eventsTimer = this.d.interval(() => this.assistantEventsTick(), ASSISTANT_EVENTS_BEAT_MS);
        // Reliability R7: look at the team's health every 15 minutes; a new problem raises one card (the boot grace period
        // keeps health() quiet, so nothing is raised from it either).
        // #761 review: each look stands alone, so a fault in the health look never skips the question look (or the other way round).
        this.healthReminders.hydrate();
        this.healthTimer = this.d.interval(() => {
            try {
                const problems = this.health();
                this.healthReminders.tick(problems.filter(problem => problem.code !== 'ticket-orphaned'), Date.parse(this.now()));
                this.orphanStopTick(problems);
            }
            catch (error) {
                this.d.logger.warn('superagent: health look skipped: %s', String(error));
            }
            this.questionTick();
        }, HEALTH_TICK_MS);
        this.roster.start(this.d.interval);
        this.releaseTimer ??= this.d.interval(() => { try {
            this.releaseTick();
        }
        catch (error) {
            this.d.logger.warn('superagent: release look skipped: %s', String(error));
        } }, RELEASE_TICK_MS);
        this.pushTimer ??= this.d.interval(() => { void this.decisionPush.tick().catch((error) => { this.d.logger.warn('superagent: decision push skipped: %s', String(error)); }); }, PUSH_TICK_MS);
        // Defer: start() may run while the plugin's apply() still executes, when the canvas lookups it touches are not
        // initialized yet (a TDZ crash took the plugin down on hosts with models set - review of #566). A microtask runs
        // after apply() finishes; the catch inside applyModels is the second fence.
        queueMicrotask(() => { this.applyModels(); });
        // #739 review R1: what waited on the ygl-trees version read goes out once it settles (resumeHeld), or now if it has.
        queueMicrotask(() => { this.resumeHeld(); });
        // #929 / #951 S1b: reconcile any committed ticket answers whose post-commit attachment grant or decision book write was interrupted.
        this.reconcileCommittedTicketAnswers();
        this.started = true;
        this.syncA2a();
        this.pass();
    }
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
    static BOUNDED_SET_CAP = 2_048;
    /** #990 P5: upper bound on per-session/per-ref host metadata maps (`modelResults`, `servedPeerGrants`, `piPins`). */
    static METADATA_MAP_CAP = 1_024;
    /** #990 P5: upper bound on distinct rule keys kept in `refusalCounts`. */
    static REFUSAL_COUNTS_CAP = 512;
    static trimBoundedSet(set, isLive) {
        if (set.size <= SuperagentHost.BOUNDED_SET_CAP)
            return;
        for (const candidate of set) {
            if (set.size <= SuperagentHost.BOUNDED_SET_CAP)
                break;
            if (!isLive(candidate))
                set.delete(candidate);
        }
    }
    static trimBoundedMap(map, cap, isLive) {
        if (map.size <= cap)
            return;
        for (const key of [...map.keys()]) {
            if (map.size <= cap)
                break;
            if (isLive?.(key) === true)
                continue;
            map.delete(key);
        }
    }
    /** #990 P5: write a metadata map entry as its newest; {@link trimBoundedSets} drops the oldest first. */
    static touch(map, key, value) {
        map.delete(key);
        map.set(key, value);
    }
    static addBoundedProtectingLive(set, key, isLive) {
        set.delete(key);
        set.add(key);
        SuperagentHost.trimBoundedSet(set, isLive);
    }
    isTicketOpen(ticketId) {
        const ticket = this.store.tickets.get(ticketId);
        return ticket !== undefined && ticket.ended === undefined;
    }
    trimYglReminded() {
        SuperagentHost.trimBoundedSet(this.yglReminded, id => this.isTicketOpen(id));
    }
    recordYglReminded(ticketId) {
        SuperagentHost.addBoundedProtectingLive(this.yglReminded, ticketId, id => this.isTicketOpen(id));
    }
    trimAcknowledgedCardNotices() {
        if (this.acknowledgedCardNotices.size <= SuperagentHost.BOUNDED_SET_CAP)
            return;
        const openNoticeIds = new Set();
        this.store.tickets.forEach(ticket => {
            if (ticket.ended !== undefined)
                return;
            for (const input of ticket.inputs)
                if (input.kind === 'note' && input.id.startsWith('card-notice:'))
                    openNoticeIds.add(input.id);
        });
        SuperagentHost.trimBoundedSet(this.acknowledgedCardNotices, entry => {
            const sep = entry.indexOf('\0');
            const noticeId = sep >= 0 ? entry.slice(sep + 1) : entry;
            return openNoticeIds.has(noticeId);
        });
    }
    recordAcknowledgedCardNotice(key) {
        this.acknowledgedCardNotices.delete(key);
        this.acknowledgedCardNotices.add(key);
        this.trimAcknowledgedCardNotices();
    }
    trimHandedOver() {
        SuperagentHost.trimBoundedSet(this.handedOver, id => this.store.messages.get(id)?.status === 'pending');
    }
    recordHandedOver(messageId) {
        SuperagentHost.addBoundedProtectingLive(this.handedOver, messageId, id => this.store.messages.get(id)?.status === 'pending');
    }
    /** #990: reclaim ended-ticket entries in place without waiting for any subsequent write. */
    reclaimTicketBoundedSets(ticketId) {
        this.yglReminded.delete(ticketId);
        if (this.yglReminded.size > SuperagentHost.BOUNDED_SET_CAP)
            this.trimYglReminded();
        if (this.acknowledgedCardNotices.size === 0)
            return;
        const ticket = this.store.tickets.get(ticketId);
        const closedNoticeIds = new Set();
        if (ticket !== undefined) {
            for (const input of ticket.inputs) {
                if (input.kind === 'note' && input.id.startsWith('card-notice:'))
                    closedNoticeIds.add(input.id);
            }
        }
        if (closedNoticeIds.size > 0) {
            this.store.tickets.forEach(other => {
                if (other.ended !== undefined || other.id === ticketId)
                    return;
                for (const input of other.inputs) {
                    if (input.kind === 'note' && closedNoticeIds.has(input.id))
                        closedNoticeIds.delete(input.id);
                }
            });
            if (closedNoticeIds.size > 0) {
                for (const entry of this.acknowledgedCardNotices) {
                    const sep = entry.indexOf('\0');
                    const noticeId = sep >= 0 ? entry.slice(sep + 1) : entry;
                    if (closedNoticeIds.has(noticeId))
                        this.acknowledgedCardNotices.delete(entry);
                }
            }
        }
        if (this.acknowledgedCardNotices.size > SuperagentHost.BOUNDED_SET_CAP)
            this.trimAcknowledgedCardNotices();
    }
    /** #990: converge all bounded sets and per-session/per-key metadata maps without requiring a new write. */
    trimBoundedSets() {
        if (this.yglReminded.size > SuperagentHost.BOUNDED_SET_CAP)
            this.trimYglReminded();
        if (this.acknowledgedCardNotices.size > SuperagentHost.BOUNDED_SET_CAP)
            this.trimAcknowledgedCardNotices();
        if (this.handedOver.size > SuperagentHost.BOUNDED_SET_CAP)
            this.trimHandedOver();
        if (this.modelResults.size > SuperagentHost.METADATA_MAP_CAP) {
            SuperagentHost.trimBoundedMap(this.modelResults, SuperagentHost.METADATA_MAP_CAP, id => this.isActiveTeamSession(id));
        }
        if (this.servedPeerGrants.size > SuperagentHost.METADATA_MAP_CAP) {
            SuperagentHost.trimBoundedMap(this.servedPeerGrants, SuperagentHost.METADATA_MAP_CAP, id => this.settingsValue.serves?.members.includes(id) === true);
        }
        if (this.piPins.size > SuperagentHost.METADATA_MAP_CAP) {
            // A stop reads a seat's pin after the seat left the canvas (#685 review F2): keep those of seats still holding work.
            const live = new Set([...this.settings.remoteMembers.map(r => r.ref), ...this.executor.list().map(b => b.member)]);
            SuperagentHost.trimBoundedMap(this.piPins, SuperagentHost.METADATA_MAP_CAP, ref => live.has(ref));
        }
        if (this.refusalCounts.size > SuperagentHost.REFUSAL_COUNTS_CAP) {
            SuperagentHost.trimBoundedMap(this.refusalCounts, SuperagentHost.REFUSAL_COUNTS_CAP);
        }
    }
    isActiveTeamSession(session) {
        const s = this.settings;
        return s.router === session || s.members.includes(session) || s.observers.includes(session);
    }
    /** #990: read-only sizes of bounded in-memory tracking sets/maps (diagnostics and memory-bound regression tests). */
    inMemoryCacheSizes() {
        return {
            yglReminded: this.yglReminded.size,
            acknowledgedCardNotices: this.acknowledgedCardNotices.size,
            handedOver: this.handedOver.size,
            deliveredMessageRuns: this.deliveredMessageRuns.size,
            progressGone: this.progress.goneSize(),
            modelResults: this.modelResults.size,
            servedPeerGrants: this.servedPeerGrants.size,
            piPins: this.piPins.size,
            refusalCounts: this.refusalCounts.size,
            splits: this.splits.sizes(),
            executor: this.executor.inMemoryCacheSizes(),
        };
    }
    /**
     * #1308: move ended work older than `stateKeepDays` out of the state document into the per-day archive. Nothing runs
     * when the window is 0 or unset; a run that fails (the archive cannot be written, the document is unreadable) removes
     * nothing and says why in the log. Never throws into the host's timers.
     */
    stateRetentionTick() {
        this.trimBoundedSets();
        const keepDays = this.d.stateKeepDays;
        if (keepDays === undefined || keepDays <= 0)
            return;
        // #1510 (review of #1548, S1): the ledger checks its integrations once more before retention takes their roots. A reply
        // sent asynchronously (A2A, a remote member, GitHub) is marked sent in its callback, and this run may come before the
        // next pass has seen it. When the check fails the run archives as before and the log says so; a root it archives is
        // not checked again (review of #1557, S1).
        try {
            this.recoverDeliveries();
        }
        catch (fault) {
            this.d.logger.warn('superagent: delivery ledger not checked before state retention: %s', String(fault));
        }
        try {
            // #1505: a split's parts stay whatever their age while its parent is in the document: the parent settles from them, and
            // its result, its ending receipt and the integration of its parts' deliverables read them after it ends. They go on the
            // run after the parent's own. So do the parts of a split cleanup not released yet, while its parent is there (#1510: a
            // repeat of the split call after that settles the cleanup all the same).
            const ids = new Set();
            this.store.tickets.forEach(ticket => { ids.add(ticket.id); });
            const held = this.splits.needed(id => ids.has(id));
            const out = applyStateRetention(this.store, { root: this.stateDir, now: Date.parse(this.now()), keepDays, held });
            if (out.pruned) {
                this.d.logger.info('superagent: state retention: archived and removed %d ticket(s), %d trigger(s), %d decision(s), %d outbox row(s), %d thread(s) older than %d day(s) into %s', out.tickets, out.triggers, out.decisions, out.outbox, out.threads, keepDays, out.archives.join(', '));
                this.pruneSplits();
            }
            else if (out.reason === 'archive-write-failed' || out.reason === 'store-unreadable')
                this.d.logger.warn('superagent: state retention skipped (%s): the document keeps every row', out.reason);
        }
        catch (error) {
            this.d.logger.warn('superagent: state retention skipped: %s', String(error));
        }
    }
    /**
     * #990 P4: once retention has moved rows out of a document it could read, drop the split records whose parent and parts
     * all left the store with them. Only then: a store that reads as empty (a state.json moved aside), or one no retention
     * empties, still holds every ticket the records may need. A released journal one of whose part requests still waits is
     * kept: it keeps that request's Eval from the router (review of #1539, S1; #1547, N2).
     */
    pruneSplits() {
        try {
            const tickets = new Set();
            this.store.tickets.forEach(ticket => { tickets.add(ticket.id); });
            const live = (id) => this.store.triggers.atOf(id) !== undefined;
            // #1510: a cleanup not released that nothing reaches any more is settled as a retry would settle it: its part requests
            // still waiting are ignored (the router is never asked about them), then it is released, so the prune below takes it.
            // A part request that still waits keeps it held until a later run archives something: this step follows only such a run.
            for (const [trigger, cleanup] of this.splits.unreachable(tickets, live)) {
                try {
                    this.ignoreParts(cleanup.triggers.filter(id => this.waitingTrigger(id)), 'the split did not start, and its parent and parts have left the team state');
                    this.splits.cleanupReleased(trigger);
                }
                catch (error) {
                    this.d.logger.warn('superagent: split cleanup %s still held: %s', trigger, String(error));
                }
            }
            const out = this.splits.prune(tickets, live, id => this.waitingTrigger(id));
            if (out.parentsRemoved > 0 || out.cleanupsRemoved > 0)
                this.d.logger.info('superagent: split journal retention: pruned %d parent(s), %d released cleanup(s)', out.parentsRemoved, out.cleanupsRemoved);
        }
        catch (error) {
            this.d.logger.warn('superagent: split journal retention skipped: %s', String(error));
        }
    }
    /** #931 R3a-2b: one beat of the assistant events (what the timer runs; a test may call it). Never throws. */
    assistantEventsTick() { this.events().tick(); }
    /** #931 R3c: one beat awaiting an optional async ygl evidence probe for `FOCUS`. Never throws. */
    assistantEventsTickAsync() { return this.events().tickAsync(); }
    /**
     * #931 R3b: the observer did something with this text (a request, a note, a card, a decision, an a2a_user call): the events it
     * was told whose token the text carries are settled. Never throws, and does nothing while the events are off.
     */
    assistantEventsSettle(session, text) {
        if (this.settingsValue.assistantEvents?.enabled !== true || !text.includes('[助理事件 '))
            return;
        this.events().settle(session, text);
    }
    events() {
        return this.eventRunner ??= new AssistantEventRunner({
            rule: () => this.settingsValue.assistantEvents,
            observers: () => [...this.settings.observers],
            snapshot: () => this.assistantEventsSnapshot(),
            deliver: (session, text) => Boolean(this.d.deliverToSession(session, text)),
            kept: {
                read: () => { try {
                    return JSON.parse(readFileSync(this.assistantEventsPath(), 'utf8'));
                }
                catch {
                    return undefined;
                } },
                write: state => {
                    const path = this.assistantEventsPath(), temporary = `${path}.tmp-${String(process.pid)}`;
                    try {
                        mkdirSync(dirname(path), { recursive: true });
                        writeFileSync(temporary, JSON.stringify(state), { mode: 0o600, flush: true });
                        renameSync(temporary, path);
                    }
                    catch (error) {
                        this.d.logger.warn('superagent: assistant events state not written: %s', String(error));
                    }
                },
                clear: () => { try {
                    rmSync(this.assistantEventsPath(), { force: true });
                }
                catch { /* nothing kept */ } },
            },
            // An event the observer did not settle in an hour, or that nobody could be told for an hour: the owner gets one card.
            escalate: ({ token, text, why }) => {
                const out = this.decisions.propose({ source: 'tool', by: 'assistant-events', at: this.now(), question: `团队助理没有处理事件 ${token}：${text}${why === 'undelivered' ? '（一小时里没有观察者收到它）' : '（观察者一小时内没有处理）'}`,
                    reason: `${token} · 去看团队现状；知道了 就关掉这张卡。`, spec: { level: 'P2', options: ['知道了', '先忽略 24 小时'], recommended: '知道了' } });
                if (!out.ok)
                    this.d.logger.warn('superagent: assistant event %s could not be raised for the owner (%s)', token, out.code);
                return out.ok;
            },
            now: () => this.now(),
            logger: this.d.logger,
            ...(this.d.yglEvidenceProbe !== undefined ? { yglEvidenceProbe: this.d.yglEvidenceProbe } : {}),
            ...(this.d.yglProbeTimeoutMs !== undefined ? { yglProbeTimeoutMs: this.d.yglProbeTimeoutMs } : {}),
        });
    }
    assistantEventsPath() { return join(this.stateDir, 'assistant-events.json'); }
    /**
     * #931 R3a-2b: the team as the event core wants it. Undefined while it cannot be read as one: the host has no seat source,
     * is not bound to a team, has just started, or the team is paused. Remote members are left out (the host cannot see them
     * work) and so are observers and personal assistants; a source that fails leaves its seat's idleness unknown.
     */
    assistantEventsSnapshot() {
        if (this.d.sessionLoaded === undefined || !this.teamBound() || this.d.bootSettled?.() === false || this.settingsValue.paused === true)
            return undefined;
        const part = (read) => { try {
            return read();
        }
        catch {
            return undefined;
        } };
        const nowMs = Date.parse(this.now());
        let lastActivityMs;
        let lastReadyAtMs = null;
        const reports = new Map();
        this.store.tickets.forEach(ticket => {
            const touched = Date.parse(ticket.updatedAt);
            if (Number.isFinite(touched) && (lastActivityMs === undefined || touched > lastActivityMs))
                lastActivityMs = touched;
            for (const assignment of ticket.assignments) {
                if (assignment.report?.state === 'ready') {
                    const readyAt = Date.parse(assignment.report.at);
                    if (Number.isFinite(readyAt) && (lastReadyAtMs === null || readyAt > lastReadyAtMs))
                        lastReadyAtMs = readyAt;
                }
            }
            const report = ticket.assignments.at(-1)?.report;
            const member = report === undefined ? undefined : this.executor.memberOfTicket(ticket.id)?.member ?? this.executor.lastMemberOf(ticket.id);
            if (report !== undefined && member !== undefined) {
                const kept = reports.get(member);
                if (kept === undefined || report.at > kept.at)
                    reports.set(member, { state: report.state, at: report.at });
            }
        });
        const seats = this.membersView().members
            .filter(row => row.role !== 'observer' && row.remote !== true && !this.isAssistant(row.sessionId))
            .map(row => {
            const busy = part(() => this.d.sessionBusy?.(row.sessionId));
            const queues = part(() => this.d.seatQueues?.(row.sessionId));
            const report = reports.get(row.sessionId);
            const idle = busy === undefined ? undefined : !busy;
            return { session: row.sessionId, role: row.role === 'router' ? 'router' : 'member', loaded: row.loaded, idle,
                openTickets: this.executor.ticketsOf(row.sessionId).length, ...(report !== undefined ? { lastReport: report.state } : {}), queued: queues === undefined ? 0 : queues.queued + queues.steered };
        });
        // A card that was superseded, decided or withdrawn is no longer open, so it is not here: the cards below are all current.
        const cards = this.decisions.open().filter(card => card.observerBinding !== undefined).map(card => ({ id: card.id, atMs: Date.parse(card.at), stale: false }))
            .filter(card => Number.isFinite(card.atMs));
        const balance = this.teamBalance().seats.map(row => ({
            session: row.session,
            lessonsStatus: row.lessons.status,
            lessonsImbalanced: row.lessons.status === 'ok' && row.lessons.imbalanced,
            ...(row.lessons.status === 'ok' ? { right: row.lessons.right, wrong: row.lessons.wrong } : {}),
            negationSufficient: row.negationPer100.sufficient,
            negationExceeded: row.negationPer100.exceeded,
            negationPer100: row.negationPer100.density,
            sampleChars: row.negationPer100.sampleChars,
        }));
        const goalRule = this.settingsValue.goal;
        const goalUpdatedMs = goalRule?.updatedAt !== undefined ? Date.parse(goalRule.updatedAt) : NaN;
        const goal = goalRule === undefined ? undefined : {
            text: goalRule.text,
            ...(goalRule.node !== undefined ? { node: goalRule.node } : {}),
            everyMin: goalRule.everyMin,
            ...(Number.isFinite(goalUpdatedMs) ? { updatedAtMs: goalUpdatedMs } : {}),
            lastReadyAtMs,
            yglStatus: 'ygl-skipped',
            ...(goalRule.node !== undefined && this.d.yglEvidenceProbe === undefined ? { yglSkipReason: 'no-ygl-probe' } : {}),
        };
        const sc = this.teamScorecard();
        const self = {
            breaches: sc.selfCheck.breaches.map(b => b.metric),
            summary: sc.selfCheck.breaches.map(b => b.summary).join('; '),
        };
        return { nowMs, seats, lastActivityMs, cards, balance, ...(goal !== undefined ? { goal } : {}), self };
    }
    /**
     * #931 R3d (G8): per-seat feedback balance across all local seats of this team (router, members, and observer itself;
     * excludes remote seats and `personal-assistant`). When `dsh-prompt-templates` is absent or exposes no lesson summary,
     * each seat explicitly reports `lessons: { status: 'unavailable', reason }` without fabricating `0/0`.
     */
    teamBalance(options) {
        const part = (read) => { try {
            return read();
        }
        catch {
            return undefined;
        } };
        const reportsBySeat = new Map();
        this.store.tickets.forEach(ticket => {
            const report = ticket.assignments.at(-1)?.report;
            if (report === undefined || typeof report.summary !== 'string' || report.summary.trim() === '')
                return;
            const member = this.executor.memberOfTicket(ticket.id)?.member ?? this.executor.lastMemberOf(ticket.id);
            if (member === undefined)
                return;
            let list = reportsBySeat.get(member);
            if (list === undefined) {
                list = [];
                reportsBySeat.set(member, list);
            }
            list.push({ at: report.at, summary: report.summary });
        });
        const inputs = this.membersView().members
            .filter(row => row.remote !== true && !this.isAssistant(row.sessionId))
            .map(row => {
            const recent = [...(reportsBySeat.get(row.sessionId) ?? [])]
                .sort((a, b) => b.at.localeCompare(a.at))
                .map(entry => entry.summary);
            const notes = part(() => this.d.seatNotes?.(row.sessionId));
            return {
                session: row.sessionId,
                ...(row.name !== undefined ? { name: row.name } : {}),
                role: row.role === 'router' ? 'router' : row.role === 'observer' ? 'observer' : 'member',
                ...(notes?.lessons !== undefined ? { lessons: notes.lessons } : {}),
                recentReports: recent,
            };
        });
        return evaluateTeamBalance(inputs, options);
    }
    /**
     * #931 R3e (J): 7-layer assistant self-scorecard derived from this team's existing ledgers (tickets, decisions, assistant
     * events, assistant call audit, and optional prompt-templates / verification signals). Readable by this team's observer
     * (`a2a_ticket_read { kind: "scorecard" }`) and the owner. Never exposes raw report/note text or credentials.
     */
    teamScorecard(options) {
        const part = (read) => { try {
            return read();
        }
        catch {
            return undefined;
        } };
        const nowMs = Date.parse(this.now());
        // Layer 1: Results (ready outcomes & recency)
        let readyCount = 0;
        let lastReadyAtMs = null;
        const observerSession = this.settings.observers[0] ?? null;
        const observerTexts = [];
        this.store.tickets.forEach(ticket => {
            for (const assignment of ticket.assignments) {
                if (assignment.report?.state === 'ready') {
                    readyCount++;
                    const atMs = Date.parse(assignment.report.at);
                    if (Number.isFinite(atMs) && (lastReadyAtMs === null || atMs > lastReadyAtMs))
                        lastReadyAtMs = atMs;
                }
            }
            if (observerSession !== null) {
                const prefix = `${observerSession}:`;
                for (const input of ticket.inputs) {
                    if (input.kind === 'note' && typeof input.text === 'string' && input.text.includes(prefix)) {
                        observerTexts.push({ at: input.at ?? ticket.updatedAt, text: input.text });
                    }
                }
            }
        });
        // Layer 2 & 5: Owner Burden + Observer Decisions (including 24h owner overrides)
        let ownerDecisionsCount = 0;
        const ownerHandleDurationsMs = [];
        for (const card of this.decisions.list()) {
            if (card.decided !== undefined && (card.decided.by === undefined || card.decided.by === 'delegate')) {
                ownerDecisionsCount++;
                const start = Date.parse(card.at), end = Date.parse(card.decided.at);
                if (Number.isFinite(start) && Number.isFinite(end) && end >= start)
                    ownerHandleDurationsMs.push(end - start);
            }
        }
        const waitingCardsCount = this.decisions.open().length;
        const obsHistory = this.decisions.observerHistory();
        let overriddenWithin24h = 0;
        const byTargetKind = {};
        for (const card of obsHistory) {
            const dec = card.observerDecision;
            const kind = dec.target?.kind ?? card.source;
            byTargetKind[kind] = (byTargetKind[kind] ?? 0) + 1;
            if (typeof dec.reason === 'string' && dec.reason.trim() !== '') {
                observerTexts.push({ at: dec.at, text: dec.reason });
            }
            if (dec.correction !== undefined) {
                const decMs = Date.parse(dec.at), corrMs = Date.parse(dec.correction.at);
                if (Number.isFinite(decMs) && Number.isFinite(corrMs) && corrMs - decMs <= OBSERVER_DECISION_WINDOW_MS) {
                    overriddenWithin24h++;
                }
            }
        }
        // Layer 3: Team Flow
        const teamFlow = this.eventRunner !== undefined
            ? this.eventRunner.flowMetrics()
            : { available: false, freeMinutes: 0, haltMinutes: 0, pileCount: 0, jamCount: 0, openEventsCount: 0, responseDelaysMs: [] };
        // Layer 4: Interventions (by method from assistant call audit + observer decisions)
        const byMethod = {};
        const auditOut = this.assistantCalls(200);
        if (auditOut.ok === true && Array.isArray(auditOut.calls)) {
            for (const row of auditOut.calls) {
                if (typeof row.command === 'string' && row.command !== 'help') {
                    byMethod[row.command] = (byMethod[row.command] ?? 0) + 1;
                }
            }
        }
        if (obsHistory.length > 0 && byMethod.decide === undefined) {
            byMethod.decide = obsHistory.length;
        }
        const signals = part(() => this.d.scorecardSignals?.());
        // Layer 7: Self Balance (observer's own lessons & recent notes)
        const observerNotes = observerSession !== null ? part(() => this.d.seatNotes?.(observerSession)) : undefined;
        const recentTexts = [...observerTexts].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 5).map(r => r.text);
        return evaluateScorecard({
            nowMs,
            results: { readyCount, lastReadyAtMs },
            ownerBurden: { ownerDecisionsCount, waitingCardsCount, ownerHandleDurationsMs },
            teamFlow,
            interventions: {
                byMethod,
                ...(signals?.reviewedCount !== undefined ? { reviewedCount: signals.reviewedCount } : {}),
                ...(signals?.adoptedCount !== undefined ? { adoptedCount: signals.adoptedCount } : {}),
                ...(signals?.interruptedGoodDirectionCount !== undefined ? { interruptedGoodDirectionCount: signals.interruptedGoodDirectionCount } : {}),
            },
            decisions: { total: obsHistory.length, overriddenWithin24h, byTargetKind },
            claimAccuracy: signals !== undefined && (signals.checkedCount !== undefined || signals.falseCompletionCount !== undefined)
                ? {
                    ...(signals.checkedCount !== undefined ? { checkedCount: signals.checkedCount } : {}),
                    ...(signals.falseCompletionCount !== undefined ? { falseCompletionCount: signals.falseCompletionCount } : {}),
                }
                : undefined,
            selfBalance: {
                observerSession,
                ...(observerNotes?.lessons !== undefined ? { lessons: observerNotes.lessons } : {}),
                recentTexts,
            },
        }, options);
    }
    stop() { try {
        this.decisions.close();
    }
    catch (error) {
        this.d.logger.warn('superagent: decision book not written on stop: %s', String(error));
    } this.executor.close(); this.roster.close(); this.disposeTimer?.(); this.disposeTimer = undefined; this.retentionTimer?.(); this.retentionTimer = undefined; this.eventsTimer?.(); this.eventsTimer = undefined; this.healthTimer?.(); this.healthTimer = undefined; this.pushTimer?.(); this.pushTimer = undefined; this.releaseTimer?.(); this.releaseTimer = undefined; this.started = false; return this.a2a.stop(); }
    /** Run the A2A Source's mailbox loop exactly while its Source is on. */
    syncA2a() {
        if (this.started && this.settingsValue.sources.a2a)
            this.a2a.start();
        else
            void this.a2a.stop();
    }
    /** Whether a local session is the router or a member (of this team, or of the team this host serves): no A2A work either way. */
    roleOf(sessionId) {
        if (this.settingsValue.router === sessionId)
            return 'router';
        return this.settings.members.includes(sessionId) || this.settingsValue.serves?.members.includes(sessionId) === true ? 'member' : undefined;
    }
    /** Whether a session is one of this team's observers: a local member created under the observer preset. */
    isObserver(sessionId) { return this.settings.observers.includes(sessionId); }
    /**
     * #881 v2 B1: the status of one exact outbound result (ticket and task), for the router, a member truly working that open
     * ticket on this host, or an observer (status alone, open tickets only). Everything else, and any unknown or out-of-scope
     * pair, gets the same refusal with no hint of what exists. Bodies are not served in this slice.
     */
    outboundResult(session, ticketId, taskId) {
        const role = this.resultRole(session, ticketId);
        if (role === undefined)
            return { ...RESULT_UNAVAILABLE };
        const record = this.outbound.list().find(r => r.ticketId === ticketId && (r.task === taskId || (r.attempts ?? []).some(a => a.task === taskId)));
        if (record === undefined || record.narrowRecovery !== undefined)
            return { ...RESULT_UNAVAILABLE };
        const current = record.task === taskId;
        const view = current ? this.outboundResults.view(ticketId, taskId) : undefined;
        const result = view !== undefined ? { ...view }
            : current && (record.state === 'sent' || record.state === 'sending') ? { status: 'pending' }
                : current && record.state === 'answered' ? { status: 'unavailable', reason: 'source-unproven', hasBody: false }
                    : { status: 'unavailable' };
        if (role === 'observer')
            return { ok: true, status: result['status'] };
        if (result['status'] !== 'ready' && result['status'] !== 'truncated')
            return { ok: true, ...result };
        // #881 v2 B4: a body leaves only through policy, then an audit row on disk, then a restricted mark on disk, then the
        // same authorization rechecked. Any step that fails withholds it (a row without a delivery is acceptable).
        const body = this.outboundResults.bodyOf(ticketId, taskId);
        const withheld = (reason) => ({ ok: true, ...result, status: 'unavailable', reason, hasBody: true });
        if (body === undefined)
            return withheld('storage');
        const verdict = (this.d.disclosure ?? DENY_ALL)({ ticketId, task: taskId, ...(body.outcome !== undefined ? { outcome: body.outcome } : {}), bodyHash: body.hash, source: body.source });
        if (!verdict.allow)
            return withheld('policy');
        if (this.resultAudit.record({ session, role, ticketId, task: taskId, bodyHash: body.hash, rule: verdict.rule }) !== 'recorded')
            return withheld('audit');
        if (this.d.restrict?.(session) !== true)
            return withheld('storage');
        if (this.resultRole(session, ticketId) !== role || this.outboundResults.bodyOf(ticketId, taskId)?.hash !== body.hash)
            return { ...RESULT_UNAVAILABLE };
        return { ok: true, ...result, body: renderResultBody({ ticketId, task: taskId, ...(body.outcome !== undefined ? { outcome: body.outcome } : {}), clipped: body.clipped, text: body.text }) };
    }
    /** Who may read this ticket's outbound results now (B1), or undefined: router; observer and bound local member while open. */
    resultRole(session, ticketId) {
        const role = this.toolRoleOf(session);
        const ticket = this.store.tickets.get(ticketId);
        if (ticket === undefined || role === undefined || role === 'assistant')
            return undefined;
        const open = ticket.ended === undefined;
        return role === 'router' || (open && (role === 'observer' || (this.settings.members.includes(session) && this.executor.bindingFor(session, ticketId) !== undefined))) ? role : undefined;
    }
    /** Whether a local session runs the personal-assistant preset (#971). */
    isAssistant(sessionId) { return this.d.presetOf?.(sessionId) === ASSISTANT_PRESET; }
    /** Local team seats running personal-assistant: addressable as seats on the market, excluded from ticket dispatch. */
    assistants() { return this.settings.members.filter(id => this.isAssistant(id)); }
    /**
     * #931: whether a ticket or context read hands `reader` text from a seat that holds outside content: a seat on another host,
     * or a local session the host has marked. The seats are those behind the session, tickets or decisions the answer names.
     * A refused read, an empty decision list, and a ticket row of ids and states alone hand over nobody's words.
     */
    readCarriesExternal(reader, answer) {
        if (answer.ok !== true)
            return false;
        const rows = [answer.ticket, ...(Array.isArray(answer.tickets) ? answer.tickets : [])];
        const said = (text) => typeof text === 'string' && text.trim() !== '';
        const tickets = rows.flatMap(value => {
            const row = value;
            const words = said(row?.report?.summary) || said(row?.latestAssignment?.report?.summary) || said(row?.question) || said(row?.attention?.question) || (Array.isArray(row?.cardNotices) && row.cardNotices.length > 0);
            return typeof row?.id === 'string' && words ? [row.id] : [];
        });
        const seats = [
            typeof answer.session === 'string' ? answer.session : undefined,
            ...tickets.flatMap(id => [this.executor.memberOfTicket(id)?.member, this.executor.lastMemberOf(id)]),
            Array.isArray(answer.decisions) && answer.decisions.length > 0 ? this.settingsValue.router : undefined,
        ];
        return seats.some(seat => seat !== undefined && seat !== '' && seat !== reader && (this.peerRemote(seat) !== undefined || this.d.externalMarkOf?.(seat) === true));
    }
    /**
     * #931 R1c: the observer's read of one teammate's recent turns or failures (`a2a_ticket_read { kind: 'context' }`),
     * over the R1b core. This host serves one team, so "the observer's team" is this one; the seat is the session's tool role
     * here (only router or member can be read). The audit row (metadata and byte count, never text) is appended to
     * observer-context-audit.jsonl before anything is returned; a failed write refuses the read.
     */
    observerContext(actor, args) {
        const team = 'this-team';
        return readObserverContext({
            observerTeam: id => this.isObserver(id) ? team : undefined,
            seat: id => { const role = this.toolRoleOf(id); return role === undefined || this.peerRemote(id) ? undefined : { team, role }; },
            turnsOf: id => { try {
                return this.d.sessionTurns?.(id);
            }
            catch {
                return undefined;
            } },
            ...(this.d.sessionRecentTurns !== undefined ? { recentTurnsOf: (id, opts) => { try {
                    return this.d.sessionRecentTurns?.(id, opts);
                }
                catch {
                    return undefined;
                } } } : {}),
            factsOf: id => this.seatFacts(id),
            restricted: id => this.d.restricted?.(id) === true,
            now: () => Date.parse(this.now()),
            agentKinds: this.d.observerContextAgentKinds ?? new Set(),
            audit: (row) => {
                appendFileSync(join(this.stateDir, 'observer-context-audit.jsonl'), JSON.stringify({ at: this.now(), ...row }) + '\n');
                return true;
            },
        }, actor, args);
    }
    /** #931 R1e: what the host knows of one seat of this team now, for the observer's summary. */
    seatFacts(session) {
        // A source that fails reads as absent, never as empty.
        const part = (read) => { try {
            return read();
        }
        catch {
            return undefined;
        } };
        let lastReport;
        this.store.tickets.forEach(ticket => {
            if ((this.executor.memberOfTicket(ticket.id)?.member ?? this.executor.lastMemberOf(ticket.id)) !== session)
                return;
            const report = ticket.assignments.at(-1)?.report;
            if (report !== undefined && (lastReport === undefined || report.at > lastReport.at))
                lastReport = { ticketId: ticket.id, state: report.state, summary: report.summary, at: report.at };
        });
        const busy = part(() => this.d.sessionBusy?.(session));
        const queues = part(() => this.d.seatQueues?.(session));
        const lastStopReason = part(() => this.d.sessionStopReason?.(session));
        const selfChecks = part(() => this.d.selfChecksOf?.(session));
        return {
            openTickets: this.executor.ticketsOf(session).map(id => ({ id, title: this.store.tickets.get(id)?.title ?? '', stage: this.ticket(id)?.stage ?? null })),
            ...(this.settingsValue.goal !== undefined ? { goal: this.settingsValue.goal.text } : {}),
            ...(busy !== undefined ? { busy } : {}),
            ...(lastReport !== undefined ? { lastReport } : {}),
            ...(queues !== undefined ? { queues } : {}),
            ...(lastStopReason !== undefined ? { lastStopReason } : {}),
            ...(selfChecks !== undefined ? { selfChecks } : {}),
            ...part(() => this.d.seatNotes?.(session)),
        };
    }
    /** #931 5f: the assistant scope as it stands, and the commands an owner can turn on, for the owner's settings page. */
    assistantScopeView() {
        const scope = this.settingsValue.assistantScope;
        return { ok: true, scope: scope ?? null, active: scopeActive(scope), commands: assistantScopeCommands() };
    }
    /** #931 R2b: whether `a2a_user` is offered to this session: an observer of this team, with the owner's assistant scope on. */
    assistantUserOffered(session) { return this.isObserver(session) && scopeActive(this.settingsValue.assistantScope); }
    /** The name this team's `a2a_user` calls carry in the audit (`a2a_user:<team>:<session>`): its id, else its canvas, else 'team'. */
    assistantAuditTeam() { return this.d.decisionTeamId ?? this.settingsValue.canvas ?? 'team'; }
    /**
     * #931 R2c: the `a2a_user` calls of this team's assistant, newest first, for the team panel: when, which seat, which command, what it
     * named and the digest of its arguments. Only this team's rows, and never the arguments (they are not kept).
     */
    assistantCalls(limit = 50) {
        const read = this.d.assistantAuditRead;
        if (read === undefined)
            return { ok: false, code: 'not-available', error: 'this host keeps no audit to read' };
        const team = this.assistantAuditTeam();
        let rows;
        try {
            rows = read(assistantAuditMatch(team), limit);
        }
        catch {
            return { ok: false, code: 'unreadable', error: 'the audit could not be read' };
        }
        const calls = rows.flatMap(row => { const call = projectAssistantCall(row, team); return call === undefined ? [] : [call]; });
        return { ok: true, team, calls };
    }
    /** A decision for `a2a_user`: the observer's decide door. A team message grant is another design's to decide, so it is refused here. */
    assistantDecide(who, a) {
        if (this.isPeerChannelCard(a.card_id))
            return { ok: false, code: 'not-granted', error: 'a team message grant is decided with a2a_decision_decide' };
        return this.observerOrApproverDecide(who, a.card_id, a.generation, a.option, a.reason);
    }
    /** #931 5d: the request ids `session prompt` has seen lately (in memory, as the owner's prompt keeps them). */
    assistantPromptIds = new PromptIdempotency(() => Date.parse(this.now()));
    /** The router or a member of this team on this host: what an assistant reads and talks to. Never an assistant, an observer, a remote seat or a session of no team. */
    assistantSeat(session) {
        const role = this.toolRoleOf(session);
        return (role === 'router' || role === 'member') && !this.peerRemote(session);
    }
    /** #931 5d `session read`: a teammate's newest turns, through the context read's own rules. A session that holds another team's result is not served. */
    assistantSessionRead(actor, args) {
        const session = typeof args.session_id === 'string' ? args.session_id : '';
        if (this.isObserver(actor) && this.assistantSeat(session) && this.d.restricted?.(session) === true)
            return { ok: false, code: 'restricted', error: 'that session holds another team\'s result, which is not read out' };
        return this.observerContext(actor, { session_id: session, view: 'turns', turns: args.turns });
    }
    /** #931 5d `session prompt`. */
    assistantSessionPrompt(actor, prompt) {
        const deliver = this.d.seatPrompt;
        if (deliver === undefined)
            return { ok: false, code: 'not-available', error: 'this host cannot put a line into a session' };
        return promptSeat({
            isSeat: id => this.assistantSeat(id),
            idempotency: this.assistantPromptIds,
            deliver,
            // Clean only when the host says so: a host that cannot tell, treats the line as carrying outside content.
            actorClean: id => this.d.externalMarkOf?.(id) === false,
            mark: id => { this.d.markExternal?.(id); },
        }, actor, prompt);
    }
    /** Before a `session prompt` runs: load the seat it names when that seat sleeps. One the line may not go to is left alone. */
    async awakenForPrompt(args) {
        const call = peerObject(args), id = peerObject(call?.args)?.session_id;
        if (call?.command !== 'session prompt' || userCommandStatus(this.settingsValue.assistantScope, 'session prompt') !== 'allowed')
            return;
        if (typeof id === 'string' && this.assistantSeat(id))
            await this.d.awaken?.(id);
    }
    /** #931 R2b: one `a2a_user` call by the observer, through the gates, the audit that comes first, and the sweep. */
    assistantUser(actor, args) {
        const out = this.assistantUserCall(actor, args);
        // #931 R3b: a call that quotes an event's token settles that event, whatever the call was.
        if (out.ok === true)
            this.assistantEventsSettle(actor, stringsOf(args).join('\n'));
        return out;
    }
    assistantUserCall(actor, args) {
        return runAssistantUser({
            observerTeam: id => this.isObserver(id) ? this.assistantAuditTeam() : undefined,
            scope: () => this.settingsValue.assistantScope,
            audit: row => this.d.assistantUserAudit?.(row) === true,
            context: (who, query) => this.observerContext(who, query),
            teamView: () => {
                const view = this.membersView(), seats = view.members.filter(row => !this.isAssistant(row.sessionId));
                return { id: view.teamId, canvas: view.canvas, router: view.router, paused: this.settingsValue.paused === true,
                    ...(this.settingsValue.goal !== undefined ? { goal: this.settingsValue.goal } : {}),
                    seats: { router: seats.filter(row => row.role === 'router').length, observers: seats.filter(row => row.role === 'observer').length, members: seats.filter(row => row.role === 'member').length },
                    openTickets: this.store.tickets.where(ticket => ticket.ended === undefined).length, waitingCards: this.decisionCards().length };
            },
            // Only the open work, compact: no mandate, inputs or channel addresses, and none of the host's own settings.
            stateView: query => this.state({ only: query.only, openOnly: true, summary: true, ...(query.summaryMax !== undefined ? { summaryMax: query.summaryMax } : {}) }, { readOnlyHealth: true }),
            decisionView: () => this.decisionCards().map(card => ({ id: card.id, source: card.source, level: card.level, question: card.question, ...(card.reason !== undefined ? { reason: clip(card.reason, 600) } : {}),
                options: card.options, recommended: card.recommended, at: card.at, ...(card.title !== undefined ? { title: card.title } : {}),
                ...(card.ticketId !== undefined ? { ticketId: card.ticketId } : {}), ...(card.relatedTicketId !== undefined ? { relatedTicketId: card.relatedTicketId } : {}) })),
            sessionRead: (who, query) => this.assistantSessionRead(who, query),
            sessionPrompt: (who, prompt) => this.assistantSessionPrompt(who, prompt),
            membersView: () => { const view = this.membersView(); return { teamId: view.teamId, canvas: view.canvas, router: view.router, members: view.members.filter(row => !this.isAssistant(row.sessionId)).map(row => ({ sessionId: row.sessionId, name: row.name, ...(row.seatId !== undefined ? { seatId: row.seatId } : {}), role: row.role, loaded: row.loaded, ...(row.remote === true ? { remote: true } : {}), ...(row.repo !== undefined ? { repo: row.repo } : {}) })) }; },
            requestStatus: triggerId => this.requestStatus(triggerId),
            // The writes are the observer's own tools' doors: the same gates, the same audit, in the assistant's own name.
            decide: (who, a) => this.assistantDecide(who, a),
            answerWithOption: (who, a) => {
                const target = this.decisions.get(a.card_id)?.observerBinding?.target;
                if (target?.kind !== 'ticket-answer' || target.ticketId !== a.ticket_id)
                    return { ok: false, code: 'not-this-ticket', error: 'that card is not the open question of this ticket' };
                return this.assistantDecide(who, { card_id: a.card_id, generation: a.generation, option: a.option, reason: a.reason });
            },
            note: (who, ticketId, text) => this.observerNote(who, ticketId, text),
            request: (who, text) => this.requestForMember(who, text),
            teamIds: () => [this.assistantAuditTeam(), this.d.decisionTeamId, this.settingsValue.canvas].filter((id) => typeof id === 'string' && id !== ''),
            assistantCalls: limit => this.assistantCalls(limit),
        }, actor, args);
    }
    /** A session's tool list: its role, an observer or personal assistant taking its own preset role. */
    toolRoleOf(sessionId) {
        const role = this.roleOf(sessionId);
        if (role !== 'member')
            return role;
        if (this.isObserver(sessionId))
            return 'observer';
        if (this.isAssistant(sessionId))
            return 'assistant';
        return role;
    }
    /** How a member's turn ended, and whether it answered the owner in person. */
    turnOf(sessionId) {
        const turn = this.d.memberTurn?.(sessionId);
        if (turn === undefined)
            return undefined;
        // #881 v2: a session that received an outbound result body is never paraphrased; whether its turn is over is kept.
        const text = this.d.restricted?.(sessionId) === true ? RESTRICTED_TURN_TEXT : turn.text;
        return { ...turn, text, person: this.d.personMessage?.(sessionId) !== undefined };
    }
    /** #965 T08: host-issued local message ids bound to the exact `{ ticketId, run }` delivered by the host (consumed once on inbox claim). */
    deliveredMessageRuns = new Map();
    /** #965 T08: per-turn execution runs bound strictly by `(sessionId, turn)` from host-recognized inbox claims (never crosses turns). */
    turnRuns = new Map();
    /** #965 T08: latest claimed runtime turn number per session (cleared only when that exact turn settles). */
    openTurns = new Map();
    /** #965 T08: turns announced by `agent/turn-stopping` awaiting their paired `agent/status(idle)`. */
    stoppingTurns = new Map();
    /** Legacy unnumbered fallback ONLY when a caller never supplies runtime turn numbers. */
    unnumberedTurnRuns = new Map();
    /** #990: upper bound on per-session turn-run tracking and role-fallback warnings across session churn. */
    static TURN_RUN_SESSION_CAP = 512;
    static ROLE_FALLBACK_WARN_CAP = 512;
    /** #990: tracks which session tables have logged an active-session overflow warning while above cap. */
    sessionTableOverflowWarned = new Set();
    warnSessionTableOverflow(table, size) {
        if (this.sessionTableOverflowWarned.has(table))
            return;
        this.sessionTableOverflowWarned.add(table);
        this.d.logger.warn('superagent: %s has %d active sessions (above cap %d); keeping all active entries', table, size, SuperagentHost.TURN_RUN_SESSION_CAP);
    }
    clearSessionTableOverflowWarning(table, size) {
        if (size <= SuperagentHost.TURN_RUN_SESSION_CAP)
            this.sessionTableOverflowWarned.delete(table);
    }
    /** #990: whether `sessionId` currently has an open/stopping/unconsumed turn or active executor binding. */
    isActiveTurnSession(sessionId) {
        if (this.openTurns.has(sessionId))
            return true;
        if ((this.stoppingTurns.get(sessionId)?.length ?? 0) > 0)
            return true;
        if ((this.turnRuns.get(sessionId)?.size ?? 0) > 0)
            return true;
        if (this.unnumberedTurnRuns.has(sessionId))
            return true;
        return this.executor.hasActiveWork(sessionId);
    }
    /**
     * #990: evict only ended/idle `turnRuns` sentinels above `TURN_RUN_SESSION_CAP`.
     * Active/in-use sessions are never deleted; if active sessions alone exceed the cap, emit a warning instead.
     */
    pruneInactiveTurnSessions(protectSessionId) {
        if (this.turnRuns.size <= SuperagentHost.TURN_RUN_SESSION_CAP) {
            this.clearSessionTableOverflowWarning('turnRuns', this.turnRuns.size);
            return;
        }
        for (const sid of this.turnRuns.keys()) {
            if (this.turnRuns.size <= SuperagentHost.TURN_RUN_SESSION_CAP)
                break;
            if (sid === protectSessionId || this.isActiveTurnSession(sid))
                continue;
            this.turnRuns.delete(sid);
        }
        if (this.turnRuns.size > SuperagentHost.TURN_RUN_SESSION_CAP) {
            this.warnSessionTableOverflow('turnRuns', this.turnRuns.size);
        }
        else {
            this.clearSessionTableOverflowWarning('turnRuns', this.turnRuns.size);
        }
    }
    /** #990: reclaim per-session in-memory turn/warning caches when a session agent is disposed. */
    forgetSession(sessionId) {
        this.turnRuns.delete(sessionId);
        this.openTurns.delete(sessionId);
        this.stoppingTurns.delete(sessionId);
        this.unnumberedTurnRuns.delete(sessionId);
        this.roleFallbackWarned.delete(sessionId);
        this.executor.forgetMember(sessionId);
        this.clearSessionTableOverflowWarning('turnRuns', this.turnRuns.size);
        this.clearSessionTableOverflowWarning('openTurns', this.openTurns.size);
        this.clearSessionTableOverflowWarning('stoppingTurns', this.stoppingTurns.size);
        this.clearSessionTableOverflowWarning('unnumberedTurnRuns', this.unnumberedTurnRuns.size);
    }
    /** #990: read-only sizes of per-session turn-run and warning caches (diagnostics and memory-bound regressions). */
    sessionTrackingCacheSizes() {
        return {
            turnRuns: this.turnRuns.size,
            openTurns: this.openTurns.size,
            stoppingTurns: this.stoppingTurns.size,
            unnumberedTurnRuns: this.unnumberedTurnRuns.size,
            roleFallbackWarned: this.roleFallbackWarned.size,
            executorMember: this.executor.memberCacheSizes(),
        };
    }
    turnMapOf(sessionId) {
        let map = this.turnRuns.get(sessionId);
        if (map === undefined) {
            map = new Map();
            this.turnRuns.set(sessionId, map);
            this.pruneInactiveTurnSessions(sessionId);
        }
        else {
            this.turnRuns.delete(sessionId);
            this.turnRuns.set(sessionId, map);
        }
        return map;
    }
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
    bindRunMessage(sessionId, ticketId, run) {
        let bound;
        const bind = (messageId) => { if (run === undefined || messageId === '')
            return; bound = messageId; this.recordDeliveredSessionMessage(sessionId, messageId, ticketId, run); };
        const failed = () => { if (bound !== undefined)
            this.deliveredMessageRuns.delete(`${sessionId}\u0000${bound}`); };
        return {
            options: run === undefined ? [] : [{ onMessageId: bind }],
            delivered: out => {
                const ok = typeof out === 'boolean' ? out : out.ok;
                if (!ok)
                    failed();
                else if (bound === undefined && typeof out === 'object' && typeof out.messageId === 'string')
                    bind(out.messageId);
                return ok;
            },
            failed,
        };
    }
    recordDeliveredSessionMessage(sessionId, messageId, ticketId, run) {
        const key = `${sessionId}\u0000${messageId}`;
        this.deliveredMessageRuns.set(key, { ticketId, run });
        if (this.deliveredMessageRuns.size > 2048) {
            this.deliveredMessageRuns.delete(this.deliveredMessageRuns.keys().next().value);
        }
    }
    /** Whether a message to a session is a run's, what a ticket says to its member: it waits, or the turn that is open took it. */
    carriesRun(sessionId, messageId) {
        return this.deliveredMessageRuns.has(`${sessionId}\u0000${messageId}`) || this.turnRuns.get(sessionId)?.get(this.openTurns.get(sessionId) ?? -1)?.messageId === messageId;
    }
    /** #965 T08: record the exact runtime turn number announced by `agent/turn-stopping` before `agent/status(idle)`. */
    memberTurnStopping(sessionId, turn) {
        if (!Number.isInteger(turn) || turn < 0)
            return;
        const q = this.stoppingTurns.get(sessionId) ?? [];
        q.push(turn);
        if (q.length > 64)
            q.shift();
        this.stoppingTurns.delete(sessionId);
        this.stoppingTurns.set(sessionId, q);
        if (this.stoppingTurns.size > SuperagentHost.TURN_RUN_SESSION_CAP) {
            for (const [sid, pending] of this.stoppingTurns) {
                if (pending.length === 0)
                    this.stoppingTurns.delete(sid);
            }
            if (this.stoppingTurns.size > SuperagentHost.TURN_RUN_SESSION_CAP) {
                this.warnSessionTableOverflow('stoppingTurns', this.stoppingTurns.size);
            }
            else {
                this.clearSessionTableOverflowWarning('stoppingTurns', this.stoppingTurns.size);
            }
        }
    }
    /** #965 T08: read the host-recognized execution run bound to `sessionId`'s turn (never guesses from session history or crosses turns). */
    activeTurnRunOf(sessionId, ticketId, turn) {
        let entry;
        if (typeof turn === 'number' && Number.isInteger(turn) && turn >= 0) {
            entry = this.turnRuns.get(sessionId)?.get(turn);
        }
        else if (this.openTurns.has(sessionId)) {
            entry = this.turnRuns.get(sessionId)?.get(this.openTurns.get(sessionId));
        }
        else if (this.turnRuns.has(sessionId)) {
            entry = undefined;
        }
        else {
            entry = this.unnumberedTurnRuns.get(sessionId);
        }
        if (entry === undefined)
            return undefined;
        if (ticketId !== undefined && entry.ticketId !== '' && entry.ticketId !== ticketId)
            return undefined;
        return entry.run;
    }
    /**
     * #965 T08: resolve and consume ONLY the exact lifecycle event's own turn identity.
     * Returns `{ kind: 'run', run }` when bound to a host-recognized execution run,
     * `{ kind: 'unattributed' }` when no verifiable turn/run binding exists (reconcile-only: MUST NOT consume any newer active turn),
     * or `{ kind: 'legacy' }` ONLY for callers that never used turn-numbered claims.
     */
    consumeLifecycleTurnRun(sessionId, explicitRun, explicitTurn) {
        let turn = typeof explicitTurn === 'number' && Number.isInteger(explicitTurn) && explicitTurn >= 0 ? explicitTurn : undefined;
        const stoppingQueue = this.stoppingTurns.get(sessionId);
        if (turn !== undefined && stoppingQueue !== undefined) {
            const idx = stoppingQueue.indexOf(turn);
            if (idx !== -1)
                stoppingQueue.splice(idx, 1);
            if (stoppingQueue.length === 0) {
                this.stoppingTurns.delete(sessionId);
                this.clearSessionTableOverflowWarning('stoppingTurns', this.stoppingTurns.size);
            }
        }
        else if (turn === undefined && stoppingQueue !== undefined && stoppingQueue.length > 0) {
            turn = stoppingQueue.shift();
            if (stoppingQueue.length === 0) {
                this.stoppingTurns.delete(sessionId);
                this.clearSessionTableOverflowWarning('stoppingTurns', this.stoppingTurns.size);
            }
        }
        if (explicitRun !== undefined) {
            if (turn !== undefined) {
                this.turnRuns.get(sessionId)?.delete(turn);
                if (this.openTurns.get(sessionId) === turn) {
                    this.openTurns.delete(sessionId);
                    this.clearSessionTableOverflowWarning('openTurns', this.openTurns.size);
                }
                this.pruneInactiveTurnSessions();
            }
            return { kind: 'run', run: explicitRun };
        }
        if (turn !== undefined) {
            const map = this.turnRuns.get(sessionId);
            const entry = map?.get(turn);
            map?.delete(turn);
            if (this.openTurns.get(sessionId) === turn) {
                this.openTurns.delete(sessionId);
                this.clearSessionTableOverflowWarning('openTurns', this.openTurns.size);
            }
            this.pruneInactiveTurnSessions();
            return entry !== undefined ? { kind: 'run', run: entry.run } : { kind: 'unattributed' };
        }
        // No explicit turn or stopping turn: after any slot release/supersede (`requiresRunAttribution`) an unattributed
        // lifecycle event MUST reconcile-only and NEVER consume or fail an active newer turn.
        if (this.executor.requiresRunAttribution(sessionId)) {
            return { kind: 'unattributed' };
        }
        const open = this.openTurns.get(sessionId);
        if (open !== undefined) {
            const map = this.turnRuns.get(sessionId);
            const entry = map?.get(open);
            map?.delete(open);
            this.openTurns.delete(sessionId);
            this.clearSessionTableOverflowWarning('openTurns', this.openTurns.size);
            this.pruneInactiveTurnSessions();
            return entry !== undefined ? { kind: 'run', run: entry.run } : { kind: 'legacy' };
        }
        if (this.turnRuns.has(sessionId)) {
            return { kind: 'unattributed' };
        }
        const legacy = this.unnumberedTurnRuns.get(sessionId);
        this.unnumberedTurnRuns.delete(sessionId);
        this.clearSessionTableOverflowWarning('unnumberedTurnRuns', this.unnumberedTurnRuns.size);
        return legacy !== undefined ? { kind: 'run', run: legacy.run } : { kind: 'legacy' };
    }
    /** A member's turn ended (agent idle): the executor's turn-end fact — told to the served team host when it is theirs. */
    memberIdle(sessionId, run, turn) {
        const resolved = this.consumeLifecycleTurnRun(sessionId, run, turn);
        if (resolved.kind === 'unattributed')
            return;
        this.memberEvent(sessionId, 'idle', resolved.kind === 'run' ? resolved.run : undefined);
    }
    /** #1281: what a ticket was asked as, for matching a prompt or a summary against it. */
    faceOf(ticket) {
        const asked = ticket.inputs.flatMap(input => input.kind === 'trigger' ? [this.store.triggers.get(input.triggerId)?.text ?? ''] : input.kind === 'note' ? [input.text] : []);
        return { named: [ticket.title, ticket.mandate.scope, this.store.triggers.get(ticket.origin.triggerId)?.text ?? ''], referred: [...asked, ...(ticket.follows ?? []).map(f => f.thread)] };
    }
    openHeld(member) {
        return this.executor.list().filter(b => b.member === member).map(b => this.store.tickets.get(b.ticketId))
            .filter((t) => t !== undefined && t.ended === undefined);
    }
    /** #1281: the open tickets a member holds that an owner-side prompt does not name: what the prompt asks is not theirs. */
    unnamedHeld(member, text) {
        return this.openHeld(member).filter(t => !namesTicket(text, t.id, this.faceOf(t)));
    }
    /** #1281: the line an owner-side prompt carries to a member holding a ticket it is not about. */
    proxyPromptNotice(member, text) {
        const held = this.unnamedHeld(member, text);
        if (held.length === 0)
            return undefined;
        const named = held.map(t => `${t.id}「${clip(t.title.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' '), 60)}」`).join('、');
        return `[superagent] 这条代输入没有经工单，不是工单 ${named} 的输入。它的结果不要用 a2a_ticket_report 报进该单：直接在会话里回复；需要成单就用 a2a_ticket_request 提出。`;
    }
    /** #1281: a prompt was delivered. One that names a held ticket beside other numbers is remembered too, without the line. */
    notedProxyPrompt(member, text) {
        const outside = this.openHeld(member).filter(t => { const face = this.faceOf(t); return !namesTicket(text, t.id, face) || namesOtherNumbers(text, face); });
        this.executor.markProxied(member, outside.map(t => t.id));
    }
    /**
     * #1281: a ready to ask about once: the seat took such a prompt while holding the ticket, and the summary says nothing
     * of the ticket. The member repeats it with `confirm` when it is the ticket's own result.
     */
    readyNeedsConfirm(member, ticketId, summary) {
        const held = this.executor.list().find(b => b.member === member && b.ticketId === ticketId);
        const ticket = this.store.tickets.get(ticketId);
        if (held?.proxied !== true || ticket === undefined || ticket.ended !== undefined)
            return undefined;
        if (speaksOfTicket(summary, ticket.id, this.faceOf(ticket)))
            return undefined;
        return { ok: false, code: 'confirm-ticket', ticketId, error: `这张单在你手上时收到过不属于它的代输入，而这份摘要看不出和工单 ${ticketId}「${clip(ticket.title, 60)}」有关。确实是本单的结果，就带 confirm: true 再报一次；是代输入那件事的结果，就不要报进本单：直接在会话里回复，或用 a2a_ticket_request 另开。` };
    }
    /** The ticket a person stopped under this member's running turn, until that turn ends (the tool guard refuses its calls meanwhile). */
    haltedOf(sessionId) { return this.executor.haltedBy(sessionId); }
    /** A member's turn failed (agent error): retried or reported as failed — by the team host when it is theirs. */
    memberFailed(sessionId, error, run, turn) {
        const resolved = this.consumeLifecycleTurnRun(sessionId, run, turn);
        if (resolved.kind === 'unattributed')
            return;
        const turnRun = resolved.kind === 'run' ? resolved.run : undefined;
        if (this.settings.members.includes(sessionId)) {
            this.executor.memberError(sessionId, error, turnRun);
            return;
        }
        // The router's failed turn judged nothing: requests wait for it, and only the team's health says why.
        if (sessionId === this.settingsValue.router) {
            this.routerFailure = { at: this.now(), error: clip(String(error?.message ?? error), 300) };
            this.d.logger.warn('superagent: the router\'s turn failed: %s', this.routerFailure.error);
            return;
        }
        const serves = this.settingsValue.serves;
        if (serves?.members.includes(sessionId) === true && this.d.signedPost !== undefined && this.d.handleOf !== undefined) {
            // #965 T08: NEVER backfill run_id from "last received assignment" or session history; transmit ONLY the host-bound turn run.
            void this.d.signedPost(serves.url, '/a2a/superagent-team', { op: 'error', member: this.d.handleOf(sessionId), report: { error: String(error).slice(0, 500), transient: transientError(error), ...(turnRun !== undefined ? { run_id: turnRun } : {}) } })
                .catch(failure => { this.d.logger.warn('superagent: failed turn not told to the team host: %s', String(failure)); });
        }
    }
    /**
     * #965 T08: a local member session claimed `messageId` from its inbox into runtime `turn`.
     * Only a host-issued `messageId` recorded at delivery time binds `(sessionId, turn)`; any unrecognized or non-superagent
     * message that opens a turn leaves that turn unbound without disturbing other turns, so an unattributed turn can never
     * inherit an earlier run. One taken into the turn that runs (a steer, a host's injection) leaves that turn's run as it is:
     * the turn is still the one that took the ticket's message, and its end is the ticket's (#1565 follow-up).
     */
    memberInboxClaimed(sessionId, messageId, turn) {
        const key = typeof messageId === 'string' && messageId !== '' ? `${sessionId}\u0000${messageId}` : undefined;
        const delivered = key !== undefined ? this.deliveredMessageRuns.get(key) : undefined;
        const numbered = typeof turn === 'number' && Number.isInteger(turn) && turn >= 0 ? turn : undefined;
        if (numbered !== undefined) {
            const opens = this.openTurns.get(sessionId) !== numbered;
            this.endOpenTurn(sessionId, numbered);
            this.unnumberedTurnRuns.delete(sessionId);
            const map = this.turnMapOf(sessionId);
            this.openTurns.delete(sessionId);
            this.openTurns.set(sessionId, numbered);
            if (this.openTurns.size > SuperagentHost.TURN_RUN_SESSION_CAP) {
                this.warnSessionTableOverflow('openTurns', this.openTurns.size);
            }
            if (key !== undefined && delivered !== undefined) {
                this.deliveredMessageRuns.delete(key);
                map.set(numbered, { ...delivered, messageId });
                if (map.size > 64)
                    map.delete(map.keys().next().value);
                this.memberEvent(sessionId, 'read', delivered.run);
                return;
            }
            if (opens)
                map.delete(numbered);
            this.memberEvent(sessionId, 'read', undefined);
            return;
        }
        if (this.turnRuns.has(sessionId) || this.openTurns.has(sessionId)) {
            if (key !== undefined && delivered !== undefined) {
                this.deliveredMessageRuns.delete(key);
                this.memberEvent(sessionId, 'read', delivered.run);
                return;
            }
            this.memberEvent(sessionId, 'read', undefined);
            return;
        }
        if (key !== undefined && delivered !== undefined) {
            this.deliveredMessageRuns.delete(key);
            this.unnumberedTurnRuns.delete(sessionId);
            this.unnumberedTurnRuns.set(sessionId, delivered);
            if (this.unnumberedTurnRuns.size > SuperagentHost.TURN_RUN_SESSION_CAP) {
                this.warnSessionTableOverflow('unnumberedTurnRuns', this.unnumberedTurnRuns.size);
            }
            this.memberEvent(sessionId, 'read', delivered.run);
            return;
        }
        this.unnumberedTurnRuns.delete(sessionId);
        this.memberEvent(sessionId, 'read', undefined);
    }
    /**
     * #1565 follow-up: a claim into a new turn means the session's open turn ended (a session runs one turn at a time).
     * The host hears a turn end only when the whole agent goes idle, and back-to-back turns never do: a ticket's turn that
     * the seat's own plan followed at once kept the member's one slot for good. So the open turn's run hears its end now,
     * unless that run goes on: this claim, or a message still waiting in the session, is its own. The turn's run stays
     * recorded, for a late report of that turn; a later idle for it finds the ticket settled.
     */
    endOpenTurn(sessionId, turn) {
        const open = this.openTurns.get(sessionId);
        const ended = open === undefined || open === turn ? undefined : this.turnRuns.get(sessionId)?.get(open);
        if (ended === undefined)
            return;
        const prefix = `${sessionId}\u0000`;
        for (const [key, waiting] of this.deliveredMessageRuns)
            if (key.startsWith(prefix) && waiting.run === ended.run)
                return;
        this.memberEvent(sessionId, 'idle', ended.run);
    }
    /**
     * PR-F: a member's session took a message into its history (its inbox claim). The Inputs delivered to it count as read
     * from then on — as upstream's executor marks them when the message enters the session — not only once the turn ends:
     * a member that answers and reports in the same turn has read the person's message before its report.
     */
    memberClaimed(sessionId, run) {
        this.memberEvent(sessionId, 'read', run);
    }
    memberEvent(sessionId, op, run) {
        if (this.settings.members.includes(sessionId)) {
            if (op === 'idle')
                this.executor.memberIdle(sessionId, this.turnOf(sessionId), run);
            else
                this.executor.memberRead(sessionId, run);
            return;
        }
        const serves = this.settingsValue.serves;
        if (serves?.members.includes(sessionId) === true && this.d.signedPost !== undefined && this.d.handleOf !== undefined) {
            // #965 T08: NEVER backfill run_id from "last received assignment"; transmit ONLY a run bound at event generation time.
            void this.d.signedPost(serves.url, '/a2a/superagent-team', { op, member: this.d.handleOf(sessionId), ...(op === 'idle' ? { report: { ...(this.turnOf(sessionId) ?? { quiet: true, text: '' }), ...(run !== undefined ? { run_id: run } : {}) } } : run !== undefined ? { report: { run_id: run } } : {}) })
                .catch(error => { this.d.logger.warn('superagent: %s not told to the team host: %s', op, String(error)); });
        }
    }
    /** #688 R2: the turn facts each Pi seat sent that were accepted, on disk (a replay, even after a restart, does nothing). */
    piEventLog;
    /** The team's state directory (executor.json, pi-events.json, …). */
    stateDir;
    /** #1420: parsed retention archive files, by path, reused while a file keeps its identity and change stamps. */
    archivedTicketCache = new Map();
    piEvents() { return this.piEventLog ??= new PiEvents(join(this.stateDir, 'pi-events.json')); }
    /** Pi facts whose effect ran in this process (seat, run, event): never run again here, whatever the journal managed to write. */
    piApplied = new Set();
    /** Pi platform: the key each Pi seat's work was last delivered under (in memory: a seat's work does not outlive a restart). */
    piPins = new Map();
    /** PR-C2: put a card into a member's session — local by host relay, remote by a signed request to its host. */
    async deliverToMember(member, text, kind, ticketId, run) {
        // The executor filters each stored input before rendering a card. Its other input sends are
        // lifecycle notices for a proven binding (owner chat return and transient error recovery).
        // Remote intake still enforces its own admission decision; no exception is sent over the wire.
        if (kind === 'assign' && !this.memberAccepting(member) && !this.executor.ownerDesignated(ticketId, member) && !this.executor.continuingAfterRestart(ticketId, member))
            return false;
        if (isChildTeam(member))
            return await this.root.send(member, text, kind, ticketId);
        const remote = this.settings.remoteMembers.find(r => r.ref === member);
        // A CLI handle is never a session (#685 review F2): a Pi seat removed while its ticket runs still gets the stop in its
        // mailbox while its deposit is a Pi seat here (R6 takes effect at its next poll); anything else for it goes nowhere.
        // #688 C1: a Pi seat's mailbox row names the run in its context id; a stop is a control row for that run (`stop.<run>`),
        // so the seat ends that run's work without taking it as new work.
        const context = run === undefined ? undefined : kind === 'stop' ? `stop.${run}` : run;
        if (remote === undefined && CLI_HANDLE_RE.test(member)) {
            // Only under the key pinned when its work was given: never a key the deposit holds now (a re-keyed seat gets nothing).
            const pinned = kind === 'stop' ? this.piPins.get(member) : undefined;
            return pinned !== undefined ? this.d.piDeliver?.(member, pinned, piCardText(text, kind, ticketId), ticketId, context) ?? false : false;
        }
        if (remote === undefined) {
            const bind = this.bindRunMessage(member, ticketId, kind !== 'stop' ? run : undefined);
            try {
                return bind.delivered(await this.d.deliverToSession(member, text, { ticketId, ...(run !== undefined ? { run } : {}), kind }, ...bind.options));
            }
            catch (error) {
                bind.failed();
                throw error;
            }
        }
        // Pi platform P3: a Pi seat's work goes to its CLI mailbox on this host, as the Pi variant of the card.
        if (remote.platform === PI_PLATFORM) {
            const delivered = this.d.piDeliver?.(remote.ref, remote.key, piCardText(text, kind, ticketId), ticketId, context) ?? false;
            // #685 review F2: the key its work went out under, so a stop after the seat leaves the canvas still finds it (and only it).
            if (delivered)
                SuperagentHost.touch(this.piPins, remote.ref, remote.key);
            return delivered;
        }
        if (this.d.signedPost === undefined || remote.url === '')
            return false;
        const out = await this.d.signedPost(remote.url, '/a2a/superagent-member', { op: kind, member: remote.ref.replace(/@[0-9a-f]{8}$/, ''), ticket: ticketId, text, ...(run !== undefined ? { run } : {}) });
        return out.ok === true;
    }
    /**
     * PR-C2, team host side: a member host's signed report or turn end. It counts only when the signer's key is the key the
     * owner pinned for that member's ref (another instance sharing the zone and id8 has another key).
     */
    remoteEvent(op, memberHandle, signerKey, report, cliSigned = false) {
        // Pi platform P4: a Pi seat speaks only through a CLI claim, and a remote member session only through a node claim; neither
        // claim shape stands for the other kind of member.
        const entry = this.settings.remoteMembers.find(r => r.ref.replace(/@[0-9a-f]{8}$/, '') === memberHandle && r.key === signerKey && (r.platform === PI_PLATFORM) === cliSigned);
        if (entry === undefined)
            return { ok: false, code: 'not-member', error: 'no remote member of this team is that session under that key' };
        // #685 review F1: a member host vouches for what a person typed in its session; a Pi seat signs for itself, so nothing it
        // says can stand for the owner. It has the P4 vocabulary only: no rule changes, and no person flag on a turn end.
        const pi = entry.platform === PI_PLATFORM;
        if (pi && !['report', 'ack', 'handback', 'idle', 'read', 'error'].includes(String(op)))
            return { ok: false, code: 'op', error: 'a Pi seat may send report, ack, handback, idle, read or error: rule changes need the owner, whom a seat cannot speak for' };
        // #688 R2: a Pi seat's turn facts name their ticket, the run of it the work came in (each binding has its own), and an
        // event id. An event accepted before — even before a restart — is acknowledged again and does nothing (its first answer
        // may have been lost). A fact whose ticket and run are not the seat's current binding does nothing either: it never
        // touches newer work, not even a later run of the same ticket.
        if (pi && (op === 'idle' || op === 'read' || op === 'error')) {
            const fact = (report ?? {});
            const id = /^[A-Za-z0-9._:-]{1,80}$/;
            if (typeof fact.ticket_id !== 'string' || typeof fact.run_id !== 'string' || !id.test(fact.run_id) || typeof fact.event_id !== 'string' || !id.test(fact.event_id))
                return { ok: false, code: 'report', error: 'a Pi seat names the ticket (ticket_id), the run (run_id) and the event (event_id) of a turn fact' };
            const key = `${entry.ref}\u0000${fact.run_id}\u0000${fact.event_id}`;
            const recorded = this.piEvents().state(entry.ref, fact.run_id, fact.event_id);
            // Applied before, on disk or in this process: acknowledged again, and nothing runs twice.
            if (recorded === 'applied' || this.piApplied.has(key))
                return { ok: true, duplicate: true };
            const binding = this.executor.bindingOf(entry.ref);
            if (binding === undefined || binding.ticketId !== fact.ticket_id || runOf(binding) !== fact.run_id)
                return { ok: true, stale: true };
            // #688 re-review R2: the record first (pending), then the effect, then applied. A pending record that cannot be
            // written refuses the fact as retryable with no effect at all, however often it is sent.
            if (recorded === undefined) {
                try {
                    this.piEvents().record(entry.ref, fact.run_id, fact.event_id, 'pending');
                }
                catch (error) {
                    this.d.logger.warn('superagent: Pi seat %s fact %s not recorded, not applied: %s', entry.ref, fact.event_id, String(error));
                    return { ok: false, code: 'journal', retryable: true, error: 'this host could not record the fact, so it did not act on it; send it again' };
                }
            }
            const effect = this.piFact(entry.ref, op, fact);
            this.piApplied.add(key);
            if (this.piApplied.size > 4096)
                this.piApplied.delete(this.piApplied.values().next().value);
            // The effect ran: a failed `applied` write is logged, and this process still never runs it again (piApplied).
            try {
                this.piEvents().record(entry.ref, fact.run_id, fact.event_id, 'applied');
            }
            catch (error) {
                this.d.logger.warn('superagent: Pi seat %s fact %s applied, its record left pending: %s', entry.ref, fact.event_id, String(error));
            }
            return effect;
        }
        if (op === 'idle') {
            const turn = (report ?? {});
            const runId = typeof turn.run_id === 'string' && turn.run_id.trim() !== '' ? turn.run_id.trim() : undefined;
            this.executor.memberIdle(entry.ref, { quiet: turn.quiet !== false, text: typeof turn.text === 'string' ? clip(turn.text, 2_000) : '', ...(turn.person === true && !pi ? { person: true } : {}), ...(turn.stopped === true ? { stopped: true } : {}) }, runId);
            return { ok: true };
        }
        if (op === 'error') {
            const r = (report ?? {});
            const runId = typeof r.run_id === 'string' && r.run_id.trim() !== '' ? r.run_id.trim() : undefined;
            this.executor.memberError(entry.ref, Object.assign(new Error(typeof r.error === 'string' ? r.error : 'failed'), r.transient === true ? {} : { status: 400 }), runId);
            return { ok: true };
        }
        if (op === 'read') {
            const r = (report ?? {});
            const runId = typeof r.run_id === 'string' && r.run_id.trim() !== '' ? r.run_id.trim() : undefined;
            this.executor.memberRead(entry.ref, runId);
            return { ok: true };
        }
        if (op === 'rules-propose') {
            const r = (report ?? {});
            return this.proposeRules(memberScope(entry.ref), entry.ref, r.value, typeof r.reason === 'string' ? r.reason : '');
        }
        if (op === 'rules-apply') {
            const r = (report ?? {});
            return this.applyRules(memberScope(entry.ref), entry.ref, r.person);
        }
        if (op === 'ticket-request') {
            const r = (report ?? {});
            return this.requestForMember(entry.ref, typeof r.text === 'string' ? r.text : '', true);
        }
        if (op === 'ack' || op === 'handback') {
            const r = (report ?? {});
            return this.takeUp(entry.ref, op, r.trigger_id, r.text);
        }
        if (op !== 'report')
            return { ok: false, code: 'op', error: 'op must be report, ack, handback, rules-propose, rules-apply, ticket-request, read, idle or error' };
        const r = (report ?? {});
        if (typeof r.state !== 'string' || !['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped'].includes(r.state) || typeof r.summary !== 'string' || r.summary.trim() === '')
            return { ok: false, code: 'report', error: 'a report needs a state and a summary' };
        // #688 G1, #888 D2: every remote member's question is a decision card (Pi or DSH): a malformed one, inputs included, refuses
        // the whole report instead of falling back to a bare card. Inputs without a question are refused too.
        if (typeof r.question === 'string') {
            const decision = parseDecision(r);
            if (typeof decision === 'string')
                return { ok: false, code: 'decision', error: `a question for the owner is a decision card: ${decision}` };
        }
        else if (r.inputs !== undefined && r.inputs !== null)
            return { ok: false, code: 'inputs', error: 'inputs go with a question for the owner' };
        const deliveryEvidence = r.delivery_evidence !== undefined && r.delivery_evidence !== null && typeof r.delivery_evidence === 'object' && !Array.isArray(r.delivery_evidence)
            ? r.delivery_evidence
            : r.delivery_evidence !== undefined ? 'invalid' : undefined;
        if (deliveryEvidence === 'invalid')
            return { ok: false, code: 'delivery-evidence', error: 'delivery_evidence must be an object with head, base, tree and verdict' };
        return this.report(entry.ref, { state: r.state, summary: r.summary, ...(r.deliverable !== undefined ? { deliverable: r.deliverable } : {}), ...(deliveryEvidence !== undefined ? { deliveryEvidence } : {}), ...(typeof r.question === 'string' || r.question === null ? { question: r.question } : {}), ...(typeof r.answers === 'string' ? { answers: r.answers } : {}), ...(typeof r.question === 'string' && typeof parseDecision(r) !== 'string' ? { decision: parseDecision(r) } : {}) }, typeof r.ticket_id === 'string' ? r.ticket_id : undefined, typeof r.pull_request === 'string' ? r.pull_request : undefined, typeof r.run_id === 'string' && r.run_id.trim() !== '' ? r.run_id.trim() : undefined);
    }
    /** A Pi seat's turn fact for its current run (#688): the executor hears it. */
    piFact(ref, op, fact) {
        const runId = typeof fact.run_id === 'string' && fact.run_id.trim() !== '' ? fact.run_id.trim() : undefined;
        if (op === 'idle')
            this.executor.memberIdle(ref, { quiet: fact.quiet !== false, text: typeof fact.text === 'string' ? clip(fact.text, 2_000) : '' }, runId);
        else if (op === 'error')
            this.executor.memberError(ref, Object.assign(new Error(typeof fact.error === 'string' ? fact.error : 'failed'), fact.transient === true ? {} : { status: 400 }), runId);
        else
            this.executor.memberRead(ref, runId);
        return { ok: true };
    }
    /** PR-C2, member host side: work the served team host sends one of this host's member sessions, signed by its pinned key. */
    assignedWork(op, memberHandle, signerKey, text, run, ticketId) {
        const serves = this.settingsValue.serves;
        if (serves === undefined || serves.key !== signerKey)
            return { ok: false, code: 'not-team', error: 'this host serves no team under that key' };
        const local = typeof memberHandle === 'string' ? this.d.localSessionOf?.(memberHandle) : undefined;
        if (local === undefined || !serves.members.includes(local))
            return { ok: false, code: 'not-member', error: 'that session does not serve this team' };
        if (op !== 'assign' && op !== 'input' && op !== 'stop' && op !== 'reply')
            return { ok: false, code: 'op', error: 'op must be assign, input, stop or reply' };
        // v5 acceptance F4: a serve stored before presets (or a session since swapped) takes no new work on another preset;
        // a stop still reaches it.
        const wrongPreset = op === 'stop' ? undefined : presetRefusal(undefined, [local], this.d.presetOf ?? (() => undefined), true);
        if (wrongPreset !== undefined) {
            this.noteRefusal('superagent-member-preset', { target: local });
            return { ok: false, code: 'preset', error: wrongPreset };
        }
        if (typeof text !== 'string' || text === '')
            return { ok: false, code: 'text', error: 'text is required' };
        const runId = typeof run === 'string' && run.trim() !== '' ? run.trim() : undefined;
        const tid = typeof ticketId === 'string' ? ticketId.trim() : '';
        if (op === 'stop') {
            this.d.cancelTurn?.(local);
            const out = this.d.deliverToSession(local, text, { ticketId: tid, ...(runId !== undefined ? { run: runId } : {}), kind: 'stop' });
            return { ok: typeof out === 'boolean' ? out : out.ok };
        }
        if ((op === 'assign' || op === 'input') && !this.memberAccepting(local))
            return { ok: false, code: 'member-accept', error: MEMBER_ACCEPT_REFUSAL };
        // #1252: the team host sends a reply again until it hears an answer.
        const bind = this.bindRunMessage(local, tid, op === 'assign' || op === 'input' ? runId : undefined);
        try {
            return { ok: bind.delivered(this.d.deliverToSession(local, text, { ticketId: tid, ...(runId !== undefined ? { run: runId } : {}), kind: op === 'input' ? 'input' : 'assign' }, ...(op === 'reply' ? [{ oncePending: true }] : bind.options))) };
        }
        catch (error) {
            bind.failed();
            throw error;
        }
    }
    /** PR-C2, member host side: a served member's report goes to the team host (it answers whether it took it). */
    async forwardReport(member, report) {
        const serves = this.settingsValue.serves;
        if (serves === undefined || !serves.members.includes(member) || this.d.signedPost === undefined || this.d.handleOf === undefined)
            return { ok: false, code: 'not-member', error: 'this session serves no team' };
        // #965 T08: NEVER backfill run_id from last received assignment; transmit ONLY a run bound at event generation time.
        try {
            return await this.d.signedPost(serves.url, '/a2a/superagent-team', { op: 'report', member: this.d.handleOf(member), report });
        }
        catch (error) {
            return { ok: false, code: 'unreachable', error: String(error) };
        }
    }
    /** PR-F: a served member's acknowledgement or handback goes to the team host as a report does, signed. */
    async forwardTakeUp(member, op, triggerId, text) {
        const serves = this.settingsValue.serves;
        if (serves === undefined || !serves.members.includes(member) || this.d.signedPost === undefined || this.d.handleOf === undefined)
            return { ok: false, code: 'not-member', error: 'this session serves no team' };
        try {
            return await this.d.signedPost(serves.url, '/a2a/superagent-team', { op, member: this.d.handleOf(member), report: { trigger_id: triggerId, text } });
        }
        catch (error) {
            return { ok: false, code: 'unreachable', error: String(error) };
        }
    }
    /**
     * PR-F (upstream orchestrator_ack / orchestrator_trigger_handback): a member takes up a person's message that reached its
     * ticket — `ack` posts a short acknowledgement on that person's Thread, and the ticket's worker owns the message from then on;
     * `handback` returns a message that asks for work beyond the ticket to the router's assessment. Only for the ticket bound to
     * the member. A message no member took up is handed to the router when its ticket ends (the engine's letGo), so nothing a
     * person said is lost.
     */
    takeUp(member, op, triggerId, text) {
        const bindings = this.executor.list().filter(b => b.member === member);
        // #1051: the trigger is looked up on every ticket this member holds, parked ones included, by a later message (an Input) or by the
        // ticket's own origin; only a trigger found nowhere falls back to the ticket it is working on now. Without the origin match, a member
        // idle between turns (its Assignment parked, still running) was told nothing was assigned to it, or its acknowledgement landed on another ticket.
        const onTicket = (ticketId) => {
            const ticket = this.store.tickets.get(ticketId);
            return ticket !== undefined && typeof triggerId === 'string' && (ticket.origin.triggerId === triggerId || ticket.origin.triggerIds.includes(triggerId) || ticket.inputs.some(input => input.kind === 'trigger' && input.triggerId === triggerId));
        };
        const stored = typeof triggerId === 'string' ? bindings.find(b => onTicket(b.ticketId)) : undefined;
        const binding = stored ?? this.executor.bindingOf(member);
        if (binding === undefined)
            return { ok: false, code: 'not-assigned', error: 'no ticket is assigned to this session' };
        if (typeof triggerId !== 'string' || triggerId === '')
            return { ok: false, code: 'missing', error: 'trigger_id is required' };
        if (typeof text !== 'string' || text.trim() === '')
            return { ok: false, code: 'missing', error: op === 'ack' ? 'text is required' : 'reason is required' };
        try {
            if (op === 'ack') {
                const comment = this.ackComment(binding.ticketId, triggerId);
                if (comment !== undefined)
                    return comment;
                const reply = this.engine.reply({ purpose: 'acknowledgement', ticketId: binding.ticketId, triggerId, text: clip(text.trim(), 1_000) });
                this.pass();
                return { ok: true, ticketId: binding.ticketId, trigger_id: triggerId, acknowledgement: reply.status, reused: reply.reused };
            }
            const queued = this.engine.handback(binding.ticketId, triggerId, clip(text.trim(), 300));
            this.pass();
            return { ok: true, ticketId: binding.ticketId, trigger_id: triggerId, queued };
        }
        catch (error) {
            return { ok: false, code: error instanceof UserError ? error.code : 'refused', error: error instanceof Error ? error.message : String(error) };
        }
    }
    /**
     * A member takes up a person's comment on the pull request its ticket follows. The host only reads GitHub, so a comment has
     * no Channel and the engine's acknowledgement refuses it; left untaken, it would go to the router as a new message when the
     * ticket ends. Recording the take-up is what the acknowledgement does on the engine's side; nothing is posted.
     * @returns undefined for anything else, which the engine then answers.
     */
    ackComment(ticketId, triggerId) {
        const trigger = this.store.triggers.get(triggerId), ticket = this.store.tickets.get(ticketId), disposition = this.store.triggers.disposition(triggerId);
        if (trigger?.source !== GITHUB_SOURCE || trigger.human !== true || ticket === undefined || ticket.ended !== undefined)
            return undefined;
        if (disposition === undefined || !disposition.fanout.includes(ticketId) || disposition.context?.includes(ticketId) === true)
            return undefined;
        const reused = disposition.acked?.includes(ticketId) === true;
        if (!reused)
            this.store.atomic(() => { this.store.triggers.saveDisposition(triggerId, { ...disposition, acked: [...disposition.acked ?? [], ticketId] }); });
        return { ok: true, ticketId, trigger_id: triggerId, acknowledgement: 'recorded', reused, note: 'Recorded that you took this GitHub comment up. Nothing is posted on the pull request.' };
    }
    /** The person's own message this session's turn answers, if it answers one (design D11). */
    personMessageOf(session) { return this.d.personMessage?.(session); }
    /** The rule sets a settings write changed: each moves its revision, and a proposal against the old text goes stale. */
    recordOwnerEdits(before, after) {
        const change = { at: this.now(), by: 'owner' };
        const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
        if (!same(before.rules, after.rules))
            this.ruleChanges.changed('team', change);
        if ((before.dispatch ?? '') !== after.dispatch)
            this.ruleChanges.changed('dispatch', change);
        for (const member of new Set([...Object.keys(before.profiles ?? {}), ...Object.keys(after.profiles)])) {
            if (!same(before.profiles?.[member], after.profiles[member]))
                this.ruleChanges.changed(memberScope(member), change);
        }
    }
    /**
     * The team's workers: the canvas's local members and its remote members — except a remote member the team lists as an
     * A2A bot, which is a caller (the workbench market sits on the canvas to be linked, docs/ops/superagent-market-team.md),
     * never one that takes tickets. Nor is an observer (workbench-market 18 §八, design D19): it stands outside the execution
     * and takes no ticket; it stays a member of the team for the gate, its requests and its cards.
     */
    pool() { const now = this.settings; return [...now.members.filter(id => !now.observers.includes(id) && !this.isAssistant(id)), ...workerRemotes(now), ...this.childTeams().map(c => c.ref)]; }
    /** superagent-root-team: a root team's child teams, from its canvas (none for a plain team). */
    childTeams() {
        const canvas = this.settingsValue.canvas;
        return canvas === undefined ? [] : this.d.canvasTeam?.(canvas)?.children ?? [];
    }
    childSlots(member) { return isChildTeam(member) ? this.childTeams().find(c => c.ref === member)?.slots : undefined; }
    memberName(id) { return isChildTeam(id) ? childLabel(id) : this.d.sessionName?.(id) ?? id; }
    /** A member's name as it is shown anywhere (#851 review, non-blocking 3): the same cleaning as the health problems; the id when nothing is left. */
    displayName(id) { return cleanName(this.memberName(id)) ?? id; }
    /** Cleanup is a journaled hold, not an assumption that stop/ignore succeeded. A retry uses the same parent. */
    abandonParts(parent, trigger, children, triggers, error) {
        try {
            // A decide may commit then throw; derive any created tickets from the received part triggers as well.
            const accepted = this.store.decisions.list().filter(d => d.kind === 'accept' && d.triggerIds.some(id => triggers.includes(id)));
            const all = [...new Set([...children, ...accepted.flatMap(d => d.ticketId === undefined ? [] : [d.ticketId])])];
            this.splits.cleanup(parent, trigger, all, triggers, error);
            const reason = 'the split did not start: part preparation failed';
            for (const id of all) {
                const ticket = this.store.tickets.get(id);
                // #1510: a part that left the team state with its parent was archived, so it had ended: nothing can run it.
                if (ticket === undefined && this.store.tickets.get(parent) === undefined)
                    continue;
                if (ticket === undefined)
                    throw Error('created part ticket is unavailable');
                if (ticket.ended === undefined)
                    this.engine.stopTicket(id, reason);
                if (this.store.tickets.get(id)?.ended === undefined)
                    throw Error('part stop was not confirmed');
            }
            this.ignoreParts(triggers, reason);
            this.splits.cleanupReleased(trigger);
            return { ok: false, code: 'part', error };
        }
        catch (fault) {
            this.d.logger.warn('superagent: split cleanup held: %s', String(fault));
            return { ok: false, code: 'split-cleanup', error: error + '; cleanup not confirmed: ' + String(fault) + '; parent and parts held; retry this split request after recovery' };
        }
    }
    /** Ignore the part requests of a split that did not start, and confirm none still waits for an evaluation (#1008, #1510). */
    ignoreParts(triggers, reason) {
        const accepted = this.store.decisions.where(d => d.kind === 'accept' && d.triggerIds.some(id => triggers.includes(id)));
        for (const id of triggers) {
            if (this.store.triggers.get(id) === undefined)
                continue;
            if (accepted.some(d => d.triggerIds.includes(id)))
                continue;
            const prior = this.store.decisions.where(d => d.kind === 'ignore' && d.triggerIds.includes(id))[0];
            // #1519 item 2: a part request queued again after its ignore (an older host re-evaluated one, or queued it when the owner
            // took its sender card) waits in an Eval this cleanup holds from the router, so the Eval never ends: decide it again.
            // Either ignore decides it alone: an Eval it shares with another message, or with another split's part request on the
            // same thread, keeps only it, and the others wait for an Eval of their own (review of #1536, S1 and S2).
            if (prior === undefined || this.waitingTrigger(id)) {
                const settled = this.engine.ignoreRequest(id, reason);
                if (settled.kind !== 'ignore')
                    throw Error('part trigger was not ignored');
            }
            if (this.waitingTrigger(id))
                throw Error('part trigger still waits for evaluation');
        }
    }
    /**
     * Review of #1539 (S1): a released cleanup's part request queued again later, by a host before #1526 (a person re-evaluated
     * it, or the owner took its `sender` card), waits in an Eval that `flushCandidates` keeps from the router, so nothing else
     * decides it. Each pass decides it again, alone, once an Eval holds it, as the repeat call does; one that cannot be decided
     * keeps its journal. A pass reads the thread table once, and only while a released journal exists; a part request only
     * queued waits for its Eval's start, where the gate may decide it, so a pause or an Eval ahead of it costs a pass nothing
     * (review of #1547, S1, S2).
     */
    settleReleasedParts() {
        const released = this.splits.released();
        if (released.length === 0)
            return;
        const held = new Set(this.store.threads.active().flatMap(thread => thread.evaluating?.triggerIds ?? []));
        for (const [trigger, cleanup] of released) {
            if (!cleanup.triggers.some(id => held.has(id)))
                continue;
            const out = this.releasedPartsDecided(cleanup);
            if (out.code === 'split-cleanup')
                this.d.logger.warn('superagent: split cleanup %s keeps a waiting part request: %s', trigger, out.error);
        }
    }
    /**
     * A released cleanup's answer to a repeat call, once its part requests still waiting are ignored again. Its parent runs as
     * one ticket already, so `split-cleanup` here holds nothing: it says a part request is not decided yet (review of #1547, S3).
     */
    releasedPartsDecided(cleanup) {
        try {
            this.ignoreParts(cleanup.triggers.filter(id => this.waitingTrigger(id)), 'the split did not start: part preparation failed');
            return { ok: false, code: 'part', error: cleanup.error };
        }
        catch (fault) {
            return { ok: false, code: 'split-cleanup', error: cleanup.error + '; the request was accepted as one ticket (' + cleanup.parent + ') instead; a part request queued again is not decided yet (' + String(fault) + '), and the host decides it later, without the router' };
        }
    }
    /** Whether a trigger is queued on its thread or held by the thread's running evaluation. */
    waitingTrigger(id) { return this.store.threads.active().some(t => t.pending.includes(id) || t.evaluating?.triggerIds.includes(id)); }
    /** Explicit retry only; passes/restart never turn an unknown cleanup into permission to execute. */
    retrySplitCleanup(triggerId) {
        const cleanup = this.splits.cleanupFor(triggerId);
        if (cleanup === undefined)
            return undefined;
        const out = cleanup.released ? this.releasedPartsDecided(cleanup)
            : this.abandonParts(cleanup.parent, triggerId, cleanup.children, cleanup.triggers, cleanup.error);
        if (out.code === 'split-cleanup')
            return { ...out, ticket_id: cleanup.parent };
        this.releaseSplit(cleanup.parent);
        // #1510: a retry after the parent left the team state finds a ticket that has ended; say so, so nobody looks for it.
        const gone = this.store.tickets.get(cleanup.parent) === undefined ? ', which has ended and left the team state' : '';
        return { ...out, error: out.error + '; the request was accepted as one ticket (' + cleanup.parent + ')' + gone + ' instead', ticket_id: cleanup.parent };
    }
    /** A split that failed after its parent was accepted: the parent runs as an ordinary ticket after all. */
    releaseSplit(parentId) {
        const ticket = this.store.tickets.get(parentId);
        const latest = ticket?.assignments.at(-1);
        if (ticket !== undefined && !ticket.ended && !this.splitHeld(parentId) && latest !== undefined && latest.state === 'pending')
            this.executor.start(ticket, latest);
    }
    /** S3: the part of a split that an answer goes to: the one with an open question, else the first still open. */
    splitTarget(parentId) {
        const open = this.splits.children(parentId).map(id => this.store.tickets.get(id)).filter((t) => t !== undefined && !t.ended);
        return (open.find(t => t.attention !== undefined) ?? open[0])?.id;
    }
    /** A ticket no member takes: a split parent, or the ticket of a request being split right now. */
    splitHeld(ticketId) {
        if (this.splits.isParent(ticketId))
            return true;
        const ticket = this.store.tickets.get(ticketId);
        return ticket !== undefined && (this.splits.isSplitting(ticket.origin.triggerId) || this.splits.cleanupHeld(ticketId, ticket.origin.triggerId));
    }
    /** S1: whether `asked` is the request's own words (whitespace aside), so a split happens only when the request asks for parts. */
    askedIn(triggerId, asked) {
        const norm = (text) => text.replace(/\s+/g, ' ').trim();
        const words = norm(asked);
        const trigger = this.store.triggers.get(triggerId);
        return words.length >= 4 && trigger !== undefined && norm(trigger.text).includes(words);
    }
    /**
     * S2: make the parts of a parent ticket. Each part is the parent's request cloned onto a thread of its own (so a part's
     * start fans into nothing), accepted at once with the part's title and scope under the parent's rules: the router's
     * split is the decision. A part may name its member. The parent is held from members from now on.
     */
    splitParent(parentId, asked, parts, reason) {
        const parent = this.store.tickets.get(parentId);
        const origin = parent === undefined ? undefined : this.store.triggers.get(parent.origin.triggerId);
        if (parent === undefined || origin === undefined || parent.ended)
            return { ok: false, code: 'ticket', error: 'no open ticket with that id' };
        const rules = parent.mandate.basis.rules ?? [];
        const children = [], triggers = [];
        const failed = (error) => this.abandonParts(parentId, origin.id, children, triggers, error);
        const refused = [];
        const at = this.now();
        for (const [index, part] of parts.entries()) {
            const thread = origin.threads[0];
            const child = { ...origin, id: `split-${parentId.slice(0, 8)}-${String(index + 1)}-${randomUUID().slice(0, 8)}`, at,
                threads: [{ source: thread.source, id: `${thread.id}#part${String(index + 1)}` }],
                text: `[part ${String(index + 1)}/${String(parts.length)} of «${parent.title}»] ${part.scope}`, meta: { ...origin.meta, splitOf: parentId } };
            triggers.push(child.id);
            try {
                const received = this.engine.receive(child);
                if (received !== 'stored')
                    return failed(`part ${String(index + 1)} was not taken in (${received})`);
                const decision = this.engine.decide(child.id, { kind: 'accept', title: part.title, scope: part.scope, reason, ...(rules.length > 0 ? { rules: [...rules] } : {}) });
                if (decision.ticketId === undefined)
                    return failed(`part ${String(index + 1)} opened no ticket`);
                children.push(decision.ticketId);
                if (part.decisionCards !== undefined && part.decisionCards.length > 0)
                    this.executor.setDecisionCards(decision.ticketId, part.decisionCards);
                const named = this.named.namedOf(parentId);
                // Ticket eabe1586 (#865 review): a part named to a member the owner took this work off is not recorded as that
                // member's, nor handed to the parent's named seat: like accept, it goes to another member and the result says so. It asks
                // about the parent: the children are recorded as its split only after this loop, so a child cannot reach it yet.
                const excluded = part.member !== undefined && this.excludedFrom(parentId, part.member);
                if (excluded)
                    refused.push({ part: index + 1, member: part.member });
                else if (part.member !== undefined)
                    this.executor.setMember(decision.ticketId, part.member);
                else if (named !== undefined)
                    this.named.accepted(decision.ticketId, named);
            }
            catch (error) {
                return failed(`part ${String(index + 1)}: ${String(error)}`);
            }
        }
        this.splits.record(parentId, children, asked, at);
        this.d.logger.info('superagent: ticket %s split into %s', parentId, children.join(', '));
        queueMicrotask(() => this.pass());
        return { ok: true, children, refused };
    }
    /**
     * S4: a split parent whose parts have all ended ends too, with one combined report — \`ready\` when every part completed,
     * else \`failed\` part by part and then stopped (its receipt says failed).
     */
    settleSplits() {
        for (const parentId of this.splits.parentIds()) {
            const parent = this.store.tickets.get(parentId);
            if (parent === undefined || parent.ended)
                continue;
            const children = this.splits.children(parentId).map(id => this.store.tickets.get(id));
            if (children.length === 0 || children.some(child => child === undefined || child.ended === undefined))
                continue;
            const done = children.every(child => child.ended.outcome === 'completed' || child.ended.outcome === 'merged');
            const lines = children.map((child, index) => {
                const seat = this.seatOf(child.id);
                const summary = [...child.assignments].reverse().find(a => a.report !== undefined)?.report?.summary;
                return `${String(index + 1)}. ${child.title} — ${seat?.name ?? seat?.seat ?? '?'}: ${child.ended.outcome}${summary !== undefined ? `；${summary}` : ''}`;
            });
            const summary = clip(`${done ? '全部子项完成' : '部分完成（有子项未完成）'}：\n${lines.join('\n')}`, 3_000);
            try {
                if (done)
                    this.engine.report(parentId, { state: 'ready', summary });
                else {
                    this.splits.markFailed(parentId);
                    this.engine.report(parentId, { state: 'failed', summary });
                    this.engine.stopTicket(parentId, 'a part of the split did not complete');
                }
                this.recoverDeliveries();
                this.d.logger.info('superagent: split ticket %s ended (%s)', parentId, done ? 'completed' : 'failed');
            }
            catch (error) {
                this.d.logger.warn('superagent: split ticket %s not ended: %s', parentId, String(error));
            }
        }
    }
    /** S2/S4: a split parent's children as the requester sees them, and the parent's outcome once it ended. */
    splitView(ticketId) {
        if (!this.splits.isParent(ticketId))
            return undefined;
        const parent = this.store.tickets.get(ticketId);
        const tickets = this.splits.children(ticketId).flatMap(id => {
            const child = this.store.tickets.get(id);
            if (child === undefined)
                return [];
            const seat = this.seatOf(id)?.seat;
            const state = child.ended ? 'ended' : (progressState(child) ?? 'working');
            return [{ id, title: child.title.slice(0, 200), ...(seat !== undefined ? { seat } : {}), state, ...(child.ended ? { outcome: child.ended.outcome } : {}) }];
        });
        const outcome = parent?.ended === undefined ? undefined : this.splits.failed(ticketId) ? 'failed' : 'completed';
        return { tickets, ...(outcome !== undefined ? { outcome } : {}) };
    }
    /**
     * #1013: single source of truth for whether an open ticket's current `attention` has a live, version-matching decision card.
     * Shared by `questionNeedsInput`, `choicesOf`, `decisionCards` and `answer` so `user state`, `user decisions`, `user decide`
     * and `user answer` never disagree about whether a card exists or requires input.
     */
    openTicketCard(ticket) {
        if (ticket.ended !== undefined || ticket.attention === undefined)
            return undefined;
        const card = this.decisions.get(ticketCardId(ticket.id, ticket.attention.question));
        if (card === undefined || card.source !== 'ticket' || card.ticketId !== ticket.id)
            return undefined;
        if (card.decided !== undefined || card.withdrawn !== undefined || card.ownerDecisionAttempt !== undefined)
            return undefined;
        const target = card.observerBinding?.target;
        if (target?.kind === 'ticket-answer' && (target.ticketId !== ticket.id || target.questionVersion !== ticket.attention.id))
            return undefined;
        return card;
    }
    /** #888 D4 / #1013: whether a ticket's open question has a live card with an option that needs input. */
    questionNeedsInput(ticket) {
        const card = this.openTicketCard(ticket);
        return card !== undefined && needsInput(card);
    }
    /** market N1d: the answers the ticket's open question offers, from the card the member's question report raised. */
    choicesOf(ticketId) {
        const ticket = this.store.tickets.get(ticketId);
        if (ticket?.attention === undefined)
            return undefined;
        const card = this.openTicketCard(ticket);
        // #888 D4: a question with an option that needs input is decided on this host only in phase one; no choices go out.
        if (card === undefined || card.options.length === 0 || needsInput(card))
            return undefined;
        return { options: [...card.options], ...(card.recommended !== '' ? { recommended: card.recommended } : {}) };
    }
    /**
     * superagent-market-progress-roster P2, the light path: an agent's message that reached a live ticket on that ticket's own
     * thread, from the very caller the ticket was accepted from, is routed to that ticket at once — the router's `attach`,
     * made by the host — so it is not queued for the router's judgement. A person's message is the engine's to decide
     * already; another caller's message in the same conversation still goes to the router.
     */
    lightPath(triggerId) {
        const trigger = this.store.triggers.get(triggerId);
        const disposition = this.store.triggers.disposition(triggerId);
        if (trigger === undefined || trigger.human || disposition === undefined)
            return;
        for (const ticketId of disposition.fanout) {
            if (disposition.context?.includes(ticketId))
                continue;
            const ticket = this.store.tickets.get(ticketId);
            const origin = ticket !== undefined && !ticket.ended ? this.store.triggers.get(ticket.origin.triggerId) : undefined;
            if (origin === undefined || origin.human || origin.actor.source !== trigger.actor.source || origin.actor.id !== trigger.actor.id)
                continue;
            // S3: a split parent takes no work; the answer goes to the part that asked (else the first open one).
            const target = this.splits.isParent(ticketId) ? this.splitTarget(ticketId) ?? ticketId : ticketId;
            try {
                this.engine.attach(target, triggerId);
                this.d.logger.info('superagent: %s from %s goes straight to ticket %s (light path)', triggerId, trigger.actor.id, ticketId);
                this.named.answered(target, trigger.text);
                return;
            }
            catch (error) {
                this.d.logger.warn('superagent: light path for %s into %s not taken: %s', triggerId, ticketId, String(error));
            }
        }
    }
    /**
     * market N1c: the seat a ticket's receipts name as the one that took it up — its member once one holds it (the one it
     * last ran on, after it ended), else the router that accepted it — as its A2A handle (the session id where the host has none) and its name.
     */
    seatOf(ticketId) {
        const worker = this.executor.memberOfTicket(ticketId)?.member ?? this.executor.lastMemberOf(ticketId);
        const session = worker ?? this.settingsValue.router;
        if (session === undefined || session === '')
            return undefined;
        // The market shows who does the work (its 承接) from a member's seat only: the role says which one this is.
        // From the session's preset, not the canvas settings: this runs in the first pass at boot (a progress step for an open
        // ticket), before the a2a plugin's card cache exists, and reading the canvas there failed the plugin's start.
        const role = worker === undefined ? 'router' : this.d.presetOf?.(worker) === OBSERVER_PRESET ? 'observer' : 'member';
        const seat = this.d.handleOf?.(session) ?? session;
        // #861 review: the seat's name is shown (receipts, the market's 承接), so it is cleaned like every other shown name.
        const name = cleanName(plainName(this.d.sessionName?.(session)));
        // The seat's stable id (named dispatch N2), as the roster gives it: the market keys its records on it, not the handle.
        const seatId = this.named.seatIdOf(session);
        return { seat, ...(seatId !== undefined ? { seatId } : {}), ...(name !== undefined && name !== '' && name !== seat ? { name } : {}), role };
    }
    /** The stable seat id a member's team MCP calls are made as (#690 F1): the member's own, from the roster. */
    mcpSeatOf(member) { return this.named.seatIdOf(member); }
    localSeatHandle(member) {
        if (isChildTeam(member) || this.settings.remoteMembers.some(row => row.ref === member))
            return undefined;
        const handle = this.d.handleOf?.(member), parts = handle?.split('/');
        return parts?.length === 2 && ID8_TAIL.test(parts[1]) ? handle : undefined;
    }
    memberListLine() {
        const rows = this.pool().map(id => {
            const name = this.displayName(id), handle = this.localSeatHandle(id);
            return `${name === id ? id : `${name} (${id})`}${handle === undefined ? '' : ` [${handle}]`}`;
        });
        return `The team's members: ${rows.join('; ') || '(none)'}. Copy the intended full id into member (split: parts[].member), then retry and follow the returned reason.`;
    }
    /**
     * A member by its session id, the first eight of it, the short id its label shows (`import-<8hex>` for an imported session,
     * as `id8` in src/index.ts), or its name; undefined when none matches, or more than one.
     */
    resolveMember(value) {
        const wanted = value.trim().toLowerCase(), parts = wanted.split('/');
        // #921 handles are dispatch aliases, not aliases for the peer channel's shared selector.
        if (parts.length === 2 && ID8_TAIL.test(parts[1])) {
            const matches = this.pool().filter(id => this.localSeatHandle(id)?.toLowerCase() === wanted);
            return matches.length === 1 ? matches[0] : undefined;
        }
        return this.resolveSeat(value, this.pool());
    }
    resolveSeat(value, members) {
        const wanted = value.trim().toLowerCase();
        const matches = members.filter(id => {
            const short = id.replace(/^session-/, '');
            // Review of #1553 (B1): the short id the team label shows, so an imported member answers to `import-<8hex>` as well as
            // to its first eight characters; two imported members whose first eight characters agree are told apart by it.
            const labelShort = shortSessionId(id);
            // The raw name still matches, and so does the name as shown (the router only ever sees that one); two members that
            // read the same either way match together, so neither is picked. A name cleaned to nothing is reached by its id.
            const raw = this.memberName(id), shown = cleanName(raw);
            return id.toLowerCase() === wanted || short.toLowerCase() === wanted || short.slice(0, 8).toLowerCase() === wanted || labelShort.toLowerCase() === wanted
                || raw.toLowerCase() === wanted || (shown !== undefined && shown.toLowerCase() === wanted);
        });
        return matches.length === 1 ? matches[0] : undefined;
    }
    /** Whether any member has a role or rules: then an accept must name one (design D5). */
    membersProfiled() { return this.pool().some(id => this.settingsValue.profiles[id] !== undefined); }
    /** What the router sees of the team when it dispatches (design D4). */
    /** This team's ygl-trees project (design Y1c), named after its canvas; none while the team has no canvas. */
    yglProject() { return this.settingsValue.canvas === undefined ? undefined : teamYglProject(this.settingsValue.canvas); }
    /** Ask the host to make the team's project (idempotent, cached there); never in the way of the work. */
    /** This team's kb scope (design Y1e); none while the team has no canvas, or the installed ygl-trees has no kb scopes. */
    yglScope() { return this.settingsValue.canvas === undefined || this.yglCaps().kbScope !== true ? undefined : teamYglScope(this.settingsValue.canvas); }
    yglCaps() { return this.d.yglCapabilities?.() ?? YGL_UNKNOWN; }
    /** Whether cards that depend on the installed ygl-trees may go out yet (#739 review R1). */
    yglReady() { return this.d.yglReady?.() !== false; }
    /** Send what the ygl-trees barrier held: undelivered candidates and waiting launches. */
    resumeHeld() { unattended(this.d.logger, 'superagent: sending what waited', () => { this.flushCandidates(); this.executor.launch(); }); }
    ensureYglProject() { const project = this.yglProject(); if (project !== undefined) {
        try {
            this.d.ensureYglProject?.(project);
        }
        catch { /* best effort */ }
    } }
    yglRouterLines(router) {
        const project = this.yglProject();
        if (project === undefined || (this.d.hasTool?.(router, 'mcp__ygl__read') !== true && this.d.hasTool?.(router, YGL_TREES) !== true))
            return [];
        this.ensureYglProject();
        return [yglRouterLine(project, this.yglScope())];
    }
    roleFallbackWarned = new Set();
    /** #961 S2: a card drops its definitions only when the resident section is on AND can be relied on for this session; else it keeps them and says so once. */
    roleResident(session) {
        if (this.d.teamRoleInPrompt !== true)
            return false;
        if (session !== undefined && this.d.teamRoleResident?.(session) === true)
            return true;
        const key = session ?? '';
        this.d.onTeamRoleFallback?.(key);
        if (!this.roleFallbackWarned.has(key)) {
            this.roleFallbackWarned.add(key);
            while (this.roleFallbackWarned.size > SuperagentHost.ROLE_FALLBACK_WARN_CAP) {
                this.roleFallbackWarned.delete(this.roleFallbackWarned.keys().next().value);
            }
            this.d.logger.warn('superagent: team-role prompt is on but its section cannot be relied on for %s: the ticket card keeps its role and rule lines', key === '' ? '(no session)' : key);
        }
        return false;
    }
    /** Remote acceptance is enforced by its receiving host. */
    memberAccepting(member) { return this.d.memberAccepting?.(member) !== false; }
    /** Admission uses host-recorded provenance, never a label supplied in message text. */
    allowedClosedInput(input) {
        if (input.kind === 'note')
            return ['owner', 'delegate', 'host'].includes(noteAuthorOf(input));
        // These variants are generated by the engine as lifecycle or policy records.
        if (input.kind === 'policy-changed' || input.kind === 'reopen' || input.kind === 'text')
            return true;
        if (input.kind === 'trigger' && input.deliveredTo !== undefined)
            return true; // requeued after an accepted delivery
        const trigger = this.store.triggers.get(input.triggerId);
        return trigger?.actor.source === 'workbench' && trigger.actor.id === WORKBENCH_OWNER && trigger.human === true;
    }
    teamCardLines() {
        const pool = this.pool();
        const dispatch = this.settingsValue.dispatch;
        const children = this.childTeams();
        const inPrompt = this.roleResident(this.settingsValue.router);
        if (dispatch === '' && !this.membersProfiled() && children.length === 0 && pool.every(id => this.memberAccepting(id)))
            return [];
        const lines = ['The team\'s members. When you accept, name the one the work fits as member, by the dispatch rules and each member\'s role and rules:'];
        // superagent-root-team R1: a root's members are teams; the host sends each ticket to the team named, and the team's own router decides inside it.
        if (children.length > 0)
            lines.unshift(`This team is a root: its members include other teams (${children.map(c => `${childLabel(c.ref)}, up to ${String(c.slots)} at once`).join('; ')}). Name the team the work fits as member; the host sends it there and the team's own router decides who does it. To have several teams work on one request that asks for parts, split it with superagent_split.`);
        for (const id of pool) {
            const profile = this.settingsValue.profiles[id];
            const held = this.executor.bindingOf(id);
            const repo = this.settingsValue.repos[id];
            const acceptance = this.memberAccepting(id) ? '' : ' · 已关闭接单，不可派单 (not accepting new work)';
            if (inPrompt) {
                lines.push(`- ${this.displayName(id)}${acceptance} · ${held === undefined ? 'free' : `working on ${held.ticketId}`}${repo !== undefined ? ` · repository ${repo}` : ''}`);
            }
            else {
                lines.push(`- ${this.displayName(id)}${acceptance} · ${held === undefined ? 'free' : `working on ${held.ticketId}`}${repo !== undefined ? ` · repository ${repo}` : ''}${profile?.role !== undefined ? ` · role: ${clip(profile.role, 200)}` : ''}`);
                for (const rule of (profile?.rules ?? []).filter(r => r.enabled))
                    lines.push(`  - takes (${rule.name}): ${clip(rule.text, 400)}`);
            }
        }
        if (!inPrompt && dispatch !== '')
            lines.push('Dispatch rules:', clip(dispatch, 2_000));
        return lines;
    }
    /** What a member is told along with a ticket (design D6). */
    memberNotes(member, ticket) {
        const profile = this.settingsValue.profiles[member];
        const inPrompt = this.roleResident(member);
        const lines = [];
        if (!inPrompt) {
            if (profile?.role !== undefined)
                lines.push(`your role: ${profile.role}`);
            for (const rule of (profile?.rules ?? []).filter(r => r.enabled))
                lines.push(`your rule ${rule.name}: ${clip(rule.text, 600)}`);
        }
        if (profile !== undefined)
            lines.push('If this ticket does not fit your role and rules, report blocked and say why; the router will choose again.');
        // The team's memory, in the card the member acts on (owner 2026-11-10: a persona line alone was not followed).
        if (this.d.hasTool?.(member, YGL_WRITE) === true || this.d.hasTool?.(member, YGL_TREES) === true) {
            this.ensureYglProject();
            lines.push(...yglCardLines(this.yglProject(), { scope: this.yglScope(), caps: this.yglCaps(), trees: this.d.hasTool?.(member, YGL_TREES) === true }));
        }
        for (const name of ticket.mandate.basis.rules ?? []) {
            const rule = this.settingsValue.rules.find(r => r.name === name);
            if (rule !== undefined)
                lines.push(`accepted on team rule ${rule.name}: ${clip(rule.text, 600)}`);
        }
        // superagent-team-mcp M2: the team's MCP servers go through the host; a member never looks for a token (the 2026-11-11 trial).
        const servers = this.settingsValue.mcp ?? [];
        if (servers.length > 0)
            lines.push(`This team's MCP servers: ${servers.map(s => s.name).join(', ')}. Their tools are your tools named team__<server>__<tool>; call them for this ticket and the host calls the server with the token it holds. Never look for or use a token file yourself.`);
        lines.push(...this.promptCardLines('communication'));
        lines.push(...this.promptCardLines('delivery'));
        lines.push(...this.recentScoreLines(member));
        return lines;
    }
    /** dsh-prompt-templates#140: this member's own recent scores; a ledger that cannot be read only drops this section. */
    recentScoreLines(member) {
        try {
            const label = this.deliveryLabel().replace(/\s/g, '');
            return recentScoreNotes(this.deliverables.forSession(member), member, row => label + '-' + row.deliverableId.slice(0, 8));
        }
        catch (error) {
            this.d.logger.warn('superagent: recent scores for %s not added: %s', member, String(error));
            return [];
        }
    }
    /** The owner's prompt supplements as card lines (owner 2026-11-10, 对照上游): presets stand; on a clash these lose. */
    promptCardLines(which) {
        const text = this.settingsValue.prompts?.[which];
        if (text === undefined || text.trim() === '')
            return [];
        const head = which === 'communication' ? 'the owner\'s words on how this team talks (they add to the preset; where they clash, the preset stands)' : 'the owner\'s words on what delivery looks like (they add to the preset; where they clash, the preset stands)';
        return [head + ':', clip(text, PROMPT_MAX)];
    }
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
    reconcileOrphanedRunningAssignments() {
        let pool = [];
        try {
            pool = this.pool();
        }
        catch {
            pool = [];
        }
        for (const ticket of this.store.tickets.open()) {
            const latest = ticket.assignments.at(-1);
            if (latest === undefined || latest.state !== 'running')
                continue;
            if (this.executor.list().some(b => b.assignmentId === latest.id))
                continue;
            // #1265: a ticket unbound on purpose is neither lost nor to be handed back to its old seat.
            if (this.executor.isUnbound(latest.id))
                continue;
            const rawCandidate = this.executor.memberOfTicket(ticket.id)?.member ?? this.executor.lastMemberOf(ticket.id);
            const candidate = rawCandidate !== undefined ? (pool.includes(rawCandidate) ? rawCandidate : (this.named.successorOf(rawCandidate) ?? rawCandidate)) : undefined;
            const eligible = candidate !== undefined && pool.includes(candidate) && !this.credentialExcluded(ticket.id).includes(candidate);
            if (eligible) {
                const report = latest.report;
                const busy = !!latest.deliveredAt && !!report && latest.deliveredAt >= report.at;
                const settled = !!report && ['waiting', 'ready', 'blocked', 'failed'].includes(report.state) && !busy;
                if (settled) {
                    this.executor.rebindRunning(ticket, latest, candidate, 'parked');
                    this.d.logger.info('superagent: #1051 rebound orphaned parked running assignment %s of %s to %s', latest.id, ticket.id, candidate);
                    if (ticket.undelivered.length > 0)
                        this.executor.deliver(ticket, latest);
                    continue;
                }
                const binding = this.executor.rebindRunning(ticket, latest, candidate, 'active');
                this.d.logger.info('superagent: #1051 rebound orphaned active running assignment %s of %s to %s; running restart recovery', latest.id, ticket.id, candidate);
                if (!isChildTeam(candidate)) {
                    try {
                        this.engine.assignmentInterrupted(ticket.id, latest.id);
                    }
                    catch (error) {
                        this.d.logger.warn('superagent: interrupted %s not recorded: %s', latest.id, String(error));
                    }
                    const after = this.store.tickets.get(ticket.id);
                    const current = after?.assignments.find(a => a.id === latest.id);
                    if (after === undefined || after.ended !== undefined || current === undefined || current.state === 'ended') {
                        if (after !== undefined && after.ended === undefined && current?.state === 'ended' && current.endedReason === 'hostRestarted') {
                            this.executor.noteRestartInterrupted(ticket.id, candidate, latest.id, runOf(binding));
                        }
                        this.executor.dropBinding(binding.assignmentId);
                    }
                }
                continue;
            }
            if (candidate !== undefined && !pool.includes(candidate) && this.executor.memberOfTicket(ticket.id)?.named === false) {
                this.executor.clearMember(ticket.id);
            }
            if (ticket.delivery === undefined) {
                const reason = 'Host restarted without an executor binding for this running assignment; retry to re-dispatch.';
                try {
                    this.engine.deliveryFailed(ticket.id, latest.id, reason);
                    this.noteAs(ticket.id, `${reason} (assignment ${latest.id} had no active or parked seat binding after restart.)`, 'host');
                    this.d.logger.warn('superagent: #1051 orphaned running assignment %s of %s marked retryable (%s)', latest.id, ticket.id, candidate ?? 'unknown-member');
                }
                catch (error) {
                    this.d.logger.warn('superagent: orphaned running assignment %s of %s not marked retryable: %s', latest.id, ticket.id, String(error));
                }
            }
        }
    }
    /**
     * Retry a stalled open ticket. Besides upstream's failed/blocked/delivery-failed tickets, #1051 also transitions an
     * open ticket whose latest assignment is `running` yet has no active or parked binding in the executor into a retryable
     * state with a host note so `retry` never deadlocks on an unbound running assignment. A healthy `running` assignment
     * still bound to a seat keeps upstream's `notRetryable` refusal.
     */
    explicitStoppedReasonFor;
    orphanStopTarget(ticket) {
        const assignment = ticket.assignments.at(-1);
        if (ticket.ended !== undefined || assignment?.state !== 'running' || this.executor.isUnbound(assignment.id)
            || this.executor.holdsOrLaunches(ticket.id) || this.root.open().some(row => row.ticketId === ticket.id))
            return undefined;
        return { ticketId: ticket.id, assignmentId: assignment.id, reason: '健康自检：running 工单没有持票席' };
    }
    orphanStopReady() {
        return this.teamBound() && this.store.loadError === undefined && this.d.bootSettled?.() !== false && !this.executor.hasPendingReconcile();
    }
    orphanStopCurrent(target) {
        if (!this.orphanStopReady())
            return false;
        const ticket = this.store.tickets.get(target.ticketId);
        return ticket !== undefined && this.orphanStopTarget(ticket)?.assignmentId === target.assignmentId;
    }
    orphanStopTick(problems) {
        if (!this.orphanStopReady())
            return;
        const seen = new Map(this.decisions.orphanStopCards().map(card => [card.orphanStop.ticketId, card]));
        for (const card of seen.values()) {
            if (!card.decided && !card.withdrawn && !this.orphanStopCurrent(card.orphanStop)) {
                this.decisions.ownerWithdraw(card.id, { by: 'host', at: this.now(), reason: '工单已结束或原分派已恢复持票席或发生变化' });
            }
        }
        for (const problem of problems) {
            if (problem.code !== 'ticket-orphaned' || problem.ticketId === undefined || seen.has(problem.ticketId))
                continue;
            const ticket = this.store.tickets.get(problem.ticketId);
            if (ticket === undefined)
                continue;
            const target = this.orphanStopTarget(ticket);
            if (target === undefined)
                continue;
            const out = this.decisions.propose({
                source: 'health', by: 'health:orphan-stop', at: this.now(), orphanStop: target,
                question: `工单 ${target.ticketId}「${clip(ticket.title, 100)}」没有持票席。结掉还是保留？`,
                reason: target.reason,
                spec: { level: 'P0', options: ['结掉', '保留'], recommended: '保留' },
            });
            if (!out.ok)
                this.d.logger.warn('superagent: orphan stop card for %s not raised: %s', target.ticketId, out.code);
        }
    }
    /** #1330: the ticket a decision on this card would stop through the control action, for the face's stop authority check. */
    orphanStopTargetOf(id, how, option) {
        const card = this.decisions.get(id);
        if (card === undefined || card.source !== 'health' || card.orphanStop === undefined || how !== 'choose')
            return undefined;
        if (card.decided !== undefined && card.decided.orphanStopReason === undefined)
            return undefined;
        return resolveOption(card.options, option) === '结掉' ? card.orphanStop.ticketId : undefined;
    }
    applyOrphanStop(card) {
        const target = card.orphanStop;
        const reason = card.decided?.orphanStopReason;
        if (reason === undefined)
            return this.staleDecision(card.id);
        const ticket = this.store.tickets.get(target.ticketId);
        if (ticket?.assignments.at(-1)?.id === target.assignmentId && ticket.ended?.outcome === 'stopped' && ticket.ended.reason === reason) {
            return { ok: true, ticket_id: target.ticketId, stopped: true, replayed: true };
        }
        if (!this.orphanStopCurrent(target))
            return { ok: false, code: 'stale', error: 'the original assignment is no longer an orphan' };
        try {
            this.stopTicket(target.ticketId, reason);
            this.pass();
            return { ok: true, ticket_id: target.ticketId, stopped: true };
        }
        catch {
            return { ok: false, code: 'storage', retryable: true, error: 'decision saved; retry the same choice to finish stopping the ticket' };
        }
    }
    stopTicket(ticketId, reason) {
        const previous = this.explicitStoppedReasonFor;
        this.explicitStoppedReasonFor = reason === 'stopped' ? ticketId : undefined;
        try {
            return this.engine.stopTicket(ticketId, reason);
        }
        finally {
            this.explicitStoppedReasonFor = previous;
        }
    }
    retryTicket(ticketId) {
        const ticket = this.store.tickets.get(ticketId);
        const latest = ticket?.assignments.at(-1);
        if (ticket !== undefined
            && ticket.ended === undefined
            && latest !== undefined
            && latest.state === 'running'
            && !this.executor.list().some(b => b.assignmentId === latest.id)
            && !this.executor.isUnbound(latest.id)
            && ticket.delivery === undefined) {
            const reason = 'Running assignment has no active or parked seat binding; marked retryable.';
            this.engine.deliveryFailed(ticket.id, latest.id, reason);
            this.noteAs(ticket.id, `${reason} (assignment ${latest.id} was unbound when retry was requested.)`, 'host');
        }
        return this.engine.retryTicket(ticketId);
    }
    /**
     * #1265: take a person/blocked ticket off its seat and leave it blocked. The seat takes other work at once; the ticket is
     * dispatched anew, to whichever seat is free then, once a person answers it.
     */
    unbindBlocked(input) {
        const ticketId = typeof input.ticketId === 'string' ? input.ticketId.trim() : '';
        if (ticketId === '')
            return { ok: false, code: 'ticket', error: 'ticket_id is required' };
        const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
        if (reason === '')
            return { ok: false, code: 'reason', error: 'a non-empty reason is required to unbind a blocked ticket' };
        const approval = typeof input.approval === 'string' && input.approval.trim() !== '' ? clip(input.approval.trim(), 200) : undefined;
        const refused = this.unbindRefusal(ticketId);
        if (refused !== undefined)
            return refused;
        const result = this.executor.unbindBlocked({ ticketId, actor: input.actor, reason: clip(reason, 1_000), ...(approval !== undefined ? { approval } : {}), at: this.now() });
        if (!result.ok)
            return result;
        if (result.unbound) {
            this.noteAs(ticketId, `[superagent] ${input.actor} 于 ${this.now()} 摘掉了本单与 ${this.displayName(result.member)} 的执行绑定（原因：${clip(reason, 300)}）。本单保持 blocked，等人回应后重新派单。`, 'host');
        }
        return { ok: true, ticket_id: ticketId, unbound: result.unbound, member: this.displayName(result.member), ...(result.record !== undefined ? { record: result.record } : {}), slot: this.executor.slotStateOf(result.member) };
    }
    /** #1265: why this ticket cannot be unbound now, or undefined when it can (or already is). */
    unbindRefusal(ticketId) {
        const latest = this.store.tickets.get(ticketId)?.assignments.at(-1);
        if (latest !== undefined && this.executor.isUnbound(latest.id))
            return undefined;
        const found = this.executor.unbindable(ticketId);
        if (!found.ok)
            return found;
        // Same fail-closed quietness as supersede: a seat still running a turn keeps its ticket.
        if (this.executor.bindingOf(found.binding.member) === found.binding) {
            const turn = this.turnOf(found.binding.member);
            if (turn === undefined)
                return { ok: false, code: 'turn-state-unknown', error: `member ${this.displayName(found.binding.member)} turn state is unknown; the ticket stays bound` };
            if (!turn.quiet)
                return { ok: false, code: 'background-jobs-active', error: `member ${this.displayName(found.binding.member)} still has background jobs running; the ticket stays bound` };
        }
        if (this.deliverables.hasPendingTicket(ticketId))
            return { ok: false, code: 'delivery-unconfirmed', error: 'unconfirmed deliverable intent exists for this ticket' };
        return undefined;
    }
    /** #1265: the person answered an unbound ticket: end the Assignment no seat holds and queue the next one. */
    redispatchUnbound(ticketId, assignmentId) {
        try {
            // Upstream retries a stalled or undelivered Assignment; the answer has already lifted the stall.
            this.engine.deliveryFailed(ticketId, assignmentId, 'unbound while blocked; the person has answered');
            this.engine.retryTicket(ticketId);
        }
        catch (error) {
            this.d.logger.warn('superagent: unbound ticket %s not dispatched again: %s', ticketId, String(error));
        }
    }
    /** #1265: the ticket a decision would unbind: a team card about a ticket, answered with the unbind option. */
    unbindTarget(id, how, option) {
        const card = this.decisions.get(id);
        if (card === undefined || !offersUnbind(card))
            return undefined;
        const chosen = how === 'approve' ? card.recommended : how === 'choose' ? resolveOption(card.options, option) : undefined;
        return chosen === UNBIND_OPTION ? card.relatedTicketId : undefined;
    }
    /** Give a ticket to another member: one still waiting for its first, or one whose member reported it cannot go on (design D6, D7a). */
    assignTicket(ticketId, value) {
        const ticket = this.store.tickets.get(ticketId);
        if (ticket === undefined || ticket.ended !== undefined)
            return { ok: false, code: 'unknownTicket', error: this.wrongId('ticket', ticketId) };
        const member = this.resolveMember(value);
        if (member === undefined)
            return { ok: false, code: 'member', error: `no such member: ${value}. ${this.memberListLine()}` };
        if (!this.memberAccepting(member))
            return { ok: false, code: 'member-accept', error: MEMBER_ACCEPT_REFUSAL };
        // Ticket 877ca64f: say so instead of ok:true for a member this ticket will never run on.
        if (this.credentialExcluded(ticketId).includes(member))
            return { ok: false, code: 'excluded', error: `${this.displayName(member)} is excluded from this ticket: the owner took this work off it on a credential-access card; give it to another member` };
        const latest = ticket.assignments.at(-1);
        const card = this.executor.list().find(b => b.assignmentId === latest?.id)?.card;
        if (card === 'sending')
            return { ok: false, code: 'assignment-in-flight', error: 'the original assignment card is still in flight; wait for its result or stop that ticket, do not send another card' };
        if (latest?.state === 'pending' && card === undefined) {
            this.named.assigned(ticketId);
            this.executor.setMember(ticketId, member);
            return { ok: true, ticket_id: ticketId, member: this.displayName(member) };
        }
        // A restored unknown card has a failed report: only this explicit retry action (after reconciliation) creates a new run.
        // A refused reassignment leaves nothing changed (#690 F1): the running member keeps the ticket, its name and its hold.
        const before = this.executor.memberOfTicket(ticketId);
        this.executor.setMember(ticketId, member);
        try {
            this.retryTicket(ticketId);
        }
        catch (error) {
            this.executor.restoreMember(ticketId, before);
            return { ok: false, code: error instanceof UserError ? error.code : 'refused', error: `the ticket is running and its member has not reported it cannot go on: ${error instanceof Error ? error.message : String(error)}` };
        }
        this.named.assigned(ticketId);
        this.pass();
        return { ok: true, ticket_id: ticketId, member: this.displayName(member) };
    }
    /**
     * #965 / #929: auditable pre-dispatch queue priority (`normal` | `priority`) and/or qualified seat designation.
     * Only applies before dispatch (pending assignment, never preempts running or in-flight cards), preserves member pool,
     * repository, credential-exclusion and capacity guards, persists state and audit entry atomically, and is idempotent.
     */
    scheduleTicket(input) {
        const ticketId = typeof input.ticketId === 'string' ? input.ticketId.trim() : '';
        const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
        if (reason === '')
            return { ok: false, code: 'invalid-reason', error: 'a non-empty reason is required for a scheduling decision' };
        if (input.priority === undefined && input.member === undefined) {
            return { ok: false, code: 'invalid-arguments', error: 'specify priority (normal|priority) and/or member (seat id/name or null to clear)' };
        }
        let priority;
        if (input.priority !== undefined) {
            if (input.priority !== 'normal' && input.priority !== 'priority') {
                return { ok: false, code: 'invalid-priority', error: 'priority must be normal or priority' };
            }
            priority = input.priority;
        }
        const approval = typeof input.approval === 'string' && input.approval.trim() !== '' ? clip(input.approval.trim(), 200) : undefined;
        const ticket = this.store.tickets.get(ticketId);
        if (ticket === undefined || ticket.ended !== undefined)
            return { ok: false, code: 'unknownTicket', error: this.wrongId('ticket', ticketId) };
        if (this.splitHeld(ticketId))
            return { ok: false, code: 'ticket-held', error: 'a split parent ticket is held coordinating its children and is not queued on a member' };
        const latest = ticket.assignments.at(-1);
        const bindings = this.executor.list().filter(b => b.ticketId === ticketId);
        if (bindings.some(b => b.card === 'sending' || b.card === 'unknown')) {
            return { ok: false, code: 'assignment-in-flight', error: 'the assignment card is already in flight or awaiting reconciliation; priority or seat changes cannot preempt it' };
        }
        if (latest === undefined || latest.state !== 'pending' || bindings.length > 0) {
            return { ok: false, code: 'ticket-not-queued', error: 'only a waiting (pre-dispatch) ticket can have its queue priority or seat designation changed; running work is never preempted' };
        }
        let member;
        if (input.member !== undefined) {
            if (input.member === null) {
                member = null;
            }
            else if (typeof input.member === 'string' && input.member.trim() !== '') {
                const resolved = this.resolveMember(input.member);
                if (resolved === undefined)
                    return { ok: false, code: 'member', error: `no such qualified member: ${input.member}. ${this.memberListLine()}` };
                if (this.credentialExcluded(ticketId).includes(resolved)) {
                    return { ok: false, code: 'excluded', error: `${this.displayName(resolved)} is excluded from this ticket: the owner took this work off it on a credential-access card; choose another qualified seat` };
                }
                const ticketRepo = this.executor.repoOfTicket(ticketId);
                if (ticketRepo !== undefined && this.settingsValue.repos[resolved] !== ticketRepo) {
                    return { ok: false, code: 'member-repo-mismatch', error: `${this.displayName(resolved)} is not qualified for repository ${ticketRepo}` };
                }
                member = resolved;
            }
            else {
                return { ok: false, code: 'member', error: 'member must be a non-empty seat identifier/name or null to clear' };
            }
        }
        const applied = this.executor.applyScheduling({
            ticketId,
            ...(priority !== undefined ? { priority } : {}),
            ...(member !== undefined ? { member } : {}),
            reason: clip(reason, 1_000),
            actor: input.actor,
            ...(approval !== undefined ? { approval } : {}),
            at: this.now(),
        });
        if (applied.changed && typeof member === 'string')
            this.named.assigned(ticketId);
        const queue = this.queueOf(ticketId);
        const queueAhead = this.executor.queueAhead(ticketId);
        return {
            ok: true,
            ticket_id: ticketId,
            changed: applied.changed,
            ...(applied.changed ? {} : { idempotent: true }),
            priority: applied.after.priority,
            member: applied.after.member !== undefined ? this.displayName(applied.after.member) : null,
            member_id: applied.after.member ?? null,
            before: applied.before,
            after: applied.after,
            queue: queue ?? null,
            queue_ahead: queueAhead ?? null,
            ...(applied.audit !== undefined ? { audit: applied.audit } : {}),
        };
    }
    /**
     * #965 T08 Rule A: release an active execution slot after host-verifiable formal technical delivery (PR review/merge turn),
     * requiring exact `(ticketId, assignmentId, run)` binding, persisted same-run ready report + PR follow witness, and
     * fail-closed quietness (unknown turn state is refused). Keeps business ticket / PR follow / approvals open.
     */
    releaseDeliveredSlot(input) {
        const operationId = typeof input.operationId === 'string' ? input.operationId.trim() : '';
        if (operationId === '')
            return { ok: false, code: 'operation-id', error: 'operation_id is required for idempotent delivery slot release' };
        const ticketId = typeof input.ticketId === 'string' ? input.ticketId.trim() : '';
        if (ticketId === '')
            return { ok: false, code: 'ticket', error: 'ticket_id is required' };
        const assignmentId = typeof input.assignmentId === 'string' ? input.assignmentId.trim() : '';
        if (assignmentId === '')
            return { ok: false, code: 'assignment-required', error: 'assignment_id is required to bind delivery release to the exact assignment' };
        const run = typeof input.run === 'string' ? input.run.trim() : '';
        if (run === '')
            return { ok: false, code: 'run-required', error: 'run is required to bind delivery release to the exact execution generation' };
        const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
        if (reason === '')
            return { ok: false, code: 'reason', error: 'a non-empty reason is required for auditable delivery slot release' };
        const approval = typeof input.approval === 'string' && input.approval.trim() !== '' ? clip(input.approval.trim(), 200) : undefined;
        const existing = this.executor.slotReleaseByOperation(operationId);
        if (existing !== undefined) {
            if (existing.kind === 'delivery-release' && existing.ticketId === ticketId && existing.run === run && existing.assignmentId === assignmentId) {
                return { ok: true, ticket_id: ticketId, released: false, idempotent: true, record: existing, slot: this.executor.slotStateOf(existing.member) };
            }
            return { ok: false, code: 'operation-conflict', error: `operation_id ${operationId} was already committed for ${existing.kind} on ticket ${existing.ticketId}` };
        }
        if (input.evidence === null || typeof input.evidence !== 'object' || Array.isArray(input.evidence)) {
            return { ok: false, code: 'incomplete-evidence', missing: ['pr', 'head', 'base', 'tree', 'verdict', 'cleanup'], error: 'evidence object with pr, head, base, tree, verdict and cleanup=true is required' };
        }
        const ev = input.evidence;
        const SHA_RE = /^[0-9a-f]{40}$/i;
        const prRaw = typeof ev.pr === 'string' ? ev.pr.trim() : '';
        const pull = prRaw !== '' ? parsePullRequest(prRaw) : undefined;
        const head = typeof ev.head === 'string' ? ev.head.trim() : '';
        const base = typeof ev.base === 'string' ? ev.base.trim() : '';
        const tree = typeof ev.tree === 'string' ? ev.tree.trim() : '';
        const verdict = typeof ev.verdict === 'string' ? ev.verdict.trim() : '';
        const cleanup = ev.cleanup === true;
        const missing = [];
        if (pull === undefined)
            missing.push('pr');
        if (!SHA_RE.test(head))
            missing.push('head');
        if (!SHA_RE.test(base))
            missing.push('base');
        if (!SHA_RE.test(tree))
            missing.push('tree');
        if (verdict === '')
            missing.push('verdict');
        if (!cleanup)
            missing.push('cleanup');
        if (missing.length > 0) {
            return { ok: false, code: 'incomplete-evidence', missing, error: `verifiable delivery evidence is incomplete or malformed (missing/invalid: ${missing.join(', ')}); execution slot not released` };
        }
        if (this.executor.isRunConsumed(run) !== undefined) {
            return { ok: false, code: 'run-already-consumed', error: `run ${run} was already consumed (${this.executor.isRunConsumed(run).kind}); cannot release slot twice` };
        }
        const ticket = this.store.tickets.get(ticketId);
        if (ticket === undefined || ticket.ended !== undefined) {
            return { ok: false, code: 'ticket-not-open', error: `ticket ${ticketId} is unknown or already ended` };
        }
        const active = this.executor.list().find(b => b.ticketId === ticketId && b.assignmentId === assignmentId && this.executor.bindingOf(b.member) === b);
        if (active === undefined) {
            return { ok: false, code: 'not-running', error: `ticket ${ticketId} assignment ${assignmentId} does not hold an active execution slot` };
        }
        if (runOf(active) !== run) {
            return { ok: false, code: 'stale-run', error: `expected run ${run} does not match active run ${runOf(active)} of ticket ${ticketId}` };
        }
        const assignment = ticket.assignments.find(a => a.id === assignmentId && a.state === 'running');
        if (assignment === undefined) {
            return { ok: false, code: 'not-running', error: `assignment ${assignmentId} is not running on ticket ${ticketId}` };
        }
        // Host-verifiable formal delivery record bound to this exact (ticket, assignment, run) and followed PR.
        const report = assignment.report;
        if (report === undefined || report.state !== 'ready') {
            return { ok: false, code: 'unverified-delivery', error: `assignment ${assignmentId} has no persisted formal ready report; slot cannot be released` };
        }
        if (assignment.deliveredAt !== undefined && assignment.deliveredAt > report.at) {
            return { ok: false, code: 'inputs-in-flight', error: 'newer inputs were delivered after the last ready report; slot cannot be released' };
        }
        const witness = this.executor.runDeliveryWitnessOf(run);
        if (witness === undefined || witness.ticketId !== ticketId || witness.assignmentId !== assignmentId || witness.run !== run || witness.reportState !== 'ready') {
            return { ok: false, code: 'unverified-delivery', error: `no host-persisted formal delivery witness matches run ${run} of assignment ${assignmentId}` };
        }
        // Verify task source / origin trigger binding against persisted store records.
        const originTrigger = this.store.triggers.get(ticket.origin.triggerId);
        if (originTrigger === undefined || witness.originTriggerId !== ticket.origin.triggerId || witness.originSource !== originTrigger.source) {
            return { ok: false, code: 'unverified-delivery', error: `task origin ${ticket.origin.triggerId} does not match persisted delivery witness; slot cannot be released` };
        }
        const expectedThread = `${GITHUB_SOURCE}:${pull.id}`;
        const followedPr = (ticket.follows ?? []).some(f => !f.closed && f.own === true && f.thread === expectedThread);
        if (!followedPr || witness.pullId === undefined || witness.pullId !== pull.id) {
            return { ok: false, code: 'unverified-delivery', error: `PR ${pull.id} is not bound to this ticket/run's persisted PR follow witness` };
        }
        const ticketRepo = this.executor.repoOfTicket(ticketId);
        if (ticketRepo !== undefined && ticketRepo.toLowerCase() !== pull.repo.toLowerCase()) {
            return { ok: false, code: 'unverified-delivery', error: `PR repository ${pull.repo} does not match ticket repository ${ticketRepo}` };
        }
        // Mandatory complete same-run commit coordinates in the persisted report witness — missing any field fails closed!
        const missingWitness = [];
        if (witness.head === undefined || !SHA_RE.test(witness.head))
            missingWitness.push('head');
        if (witness.base === undefined || !SHA_RE.test(witness.base))
            missingWitness.push('base');
        if (witness.tree === undefined || !SHA_RE.test(witness.tree))
            missingWitness.push('tree');
        if (witness.verdict === undefined || witness.verdict === '')
            missingWitness.push('verdict');
        if (missingWitness.length > 0) {
            return { ok: false, code: 'unverified-delivery', missing: missingWitness, error: `host-persisted same-run delivery witness is incomplete (missing: ${missingWitness.join(', ')}); execution slot not released` };
        }
        if (witness.head.toLowerCase() !== head.toLowerCase()
            || witness.base.toLowerCase() !== base.toLowerCase()
            || witness.tree.toLowerCase() !== tree.toLowerCase()
            || witness.verdict.trim().toUpperCase() !== verdict.trim().toUpperCase()) {
            return { ok: false, code: 'evidence-mismatch', error: 'submitted delivery evidence does not match host-persisted same-run delivery record' };
        }
        // #965 T08 Rule A: UNCONDITIONAL host-observed PR coordinates (full head, base, AND tree) MUST exist and match.
        // Missing or mismatched host observation ALWAYS refuses and keeps the old binding.
        const prObs = this.executor.hostPrObservationOf(ticketId, expectedThread);
        if (prObs === undefined) {
            return { ok: false, code: 'unverified-delivery', missing: ['head', 'base', 'tree'], error: 'no host-observed PR head/base/tree record exists for this ticket/PR; execution slot not released' };
        }
        const missingObs = [];
        if (!SHA_RE.test(prObs.head))
            missingObs.push('head');
        if (prObs.base === undefined || !SHA_RE.test(prObs.base))
            missingObs.push('base');
        if (prObs.tree === undefined || !SHA_RE.test(prObs.tree))
            missingObs.push('tree');
        if (missingObs.length > 0) {
            return { ok: false, code: 'unverified-delivery', missing: missingObs, error: `host-observed PR record is incomplete (missing: ${missingObs.join(', ')}); execution slot not released` };
        }
        if (prObs.head.toLowerCase() !== head.toLowerCase()) {
            return { ok: false, code: 'evidence-mismatch', error: `host-observed PR head ${prObs.head} does not match submitted head ${head}` };
        }
        if (prObs.base.toLowerCase() !== base.toLowerCase()) {
            return { ok: false, code: 'evidence-mismatch', error: `host-observed PR base ${prObs.base} does not match submitted base ${base}` };
        }
        if (prObs.tree.toLowerCase() !== tree.toLowerCase()) {
            return { ok: false, code: 'evidence-mismatch', error: `host-observed PR tree ${prObs.tree} does not match submitted tree ${tree}` };
        }
        // #965 T08 Rule A: UNCONDITIONAL host-verified formal review/merge result gate (NEVER trusted from member self-report).
        // Distinguishes a host-verified FAIL verdict (valid formal delivery when verdict === 'FAIL') from missing/unverified results (refused).
        const reviewRecord = this.reviews.list().find(rev => rev.ticketId === ticketId && rev.thread === expectedThread);
        const normalizedVerdict = verdict.trim().toUpperCase();
        let verifiedRoundKind;
        let verifiedReviewTask;
        let verifiedMergeSha;
        if (reviewRecord !== undefined && reviewRecord.verdict?.checked === 'verified') {
            if (reviewRecord.head.toLowerCase() !== head.toLowerCase()) {
                return { ok: false, code: 'evidence-mismatch', error: `host-verified review head ${reviewRecord.head} does not match submitted head ${head}` };
            }
            if (this.executor.isReviewTaskConsumed(reviewRecord.task, run)) {
                return { ok: false, code: 'result-already-consumed', error: `host review task ${reviewRecord.task} was already used by an earlier slot release` };
            }
            const hostVerdict = reviewRecord.verdict.pass ? 'PASS' : 'FAIL';
            if (normalizedVerdict !== hostVerdict) {
                return { ok: false, code: 'evidence-mismatch', error: `host-verified review verdict is ${hostVerdict}, which does not match submitted verdict ${verdict}` };
            }
            verifiedRoundKind = 'review';
            verifiedReviewTask = reviewRecord.task;
        }
        else if (prObs.merged === true) {
            if (normalizedVerdict !== 'MERGED') {
                return { ok: false, code: 'evidence-mismatch', error: `host-observed PR merge requires verdict MERGED, got ${verdict}` };
            }
            verifiedRoundKind = 'merge';
            verifiedMergeSha = prObs.mergeCommitSha;
        }
        else {
            const detail = reviewRecord === undefined
                ? 'no host-persisted formal review or merge record exists for this ticket/PR'
                : reviewRecord.verdict === undefined
                    ? 'formal review request has no persisted verdict yet'
                    : `formal review verdict is ${reviewRecord.verdict.checked} (not host-verified)`;
            return { ok: false, code: 'unverified-result', missing: ['verdict'], error: `${detail}; execution slot not released` };
        }
        // #965 T08 Rule A: UNCONDITIONAL host-verified cleanup gate (NEVER trusted from member self-report).
        const worktreeName = ticket.execution?.name ?? ticket.id;
        const workspace = this.executor.workspaceFor(active.member, ticketId);
        let cleanupVerifiedAt;
        if (this.d.verifyCleanup !== undefined) {
            const check = this.d.verifyCleanup({ ticketId, assignmentId, run, member: active.member, ...(workspace !== undefined ? { workspace } : {}), worktreeName });
            if (!check?.verified) {
                return { ok: false, code: 'cleanup-unverified', missing: ['cleanup'], error: `host cleanup verification failed (${check?.reason ?? 'worktree cleanup not confirmed'}); execution slot not released` };
            }
            cleanupVerifiedAt = check.checkedAt ?? this.now();
        }
        else if (workspace !== undefined) {
            const wsExists = existsSync(workspace);
            const wtDirExists = existsSync(join(workspace, '.worktrees', worktreeName));
            const gitWtMetaExists = existsSync(join(workspace, '.git', 'worktrees', worktreeName));
            if (!wsExists || wtDirExists || gitWtMetaExists) {
                return { ok: false, code: 'cleanup-unverified', missing: ['cleanup'], error: `host workspace cleanup check failed for ${worktreeName} (workspace=${String(wsExists)}, worktree=${String(wtDirExists)}, gitMeta=${String(gitWtMetaExists)}); execution slot not released` };
            }
            cleanupVerifiedAt = this.now();
        }
        else {
            return { ok: false, code: 'cleanup-unverified', missing: ['cleanup'], error: 'no host-verifiable workspace or cleanup record is available; execution slot not released' };
        }
        if (this.deliverables.hasPendingTicket(ticketId)) {
            return { ok: false, code: 'delivery-unconfirmed', error: 'unconfirmed deliverable intent exists for this ticket; execution slot cannot be released yet' };
        }
        // Fail-closed quietness check: unknown turn state is NEVER treated as quiet.
        const turn = this.turnOf(active.member);
        if (turn === undefined) {
            return { ok: false, code: 'turn-state-unknown', error: `member ${this.displayName(active.member)} turn state is unknown; execution slot cannot be released` };
        }
        if (!turn.quiet) {
            return { ok: false, code: 'background-jobs-active', error: `member ${this.displayName(active.member)} still has background jobs running; execution slot cannot be released` };
        }
        const result = this.executor.releaseDeliveredSlot({
            operationId,
            ticketId,
            assignmentId,
            run,
            reason: clip(reason, 1_000),
            actor: input.actor,
            ...(approval !== undefined ? { approval } : {}),
            at: this.now(),
            evidence: {
                pr: prRaw,
                head,
                base,
                tree,
                verdict: normalizedVerdict,
                cleanup: true,
                roundKind: verifiedRoundKind,
                ...(verifiedReviewTask !== undefined ? { reviewTask: verifiedReviewTask } : {}),
                ...(verifiedMergeSha !== undefined ? { mergeCommitSha: verifiedMergeSha } : {}),
                ...(cleanupVerifiedAt !== undefined ? { cleanupVerifiedAt } : {}),
            },
        });
        if (!result.ok)
            return result;
        return {
            ok: true,
            ticket_id: ticketId,
            released: result.released,
            idempotent: result.idempotent,
            record: result.record,
            slot: this.executor.slotStateOf(result.record.member),
            queued: this.executor.queued(),
        };
    }
    /**
     * #965 T08 Rule B: idempotently align every committed supersede record (`committed-pending-reconcile`) with the ticket
     * store before allowing scheduling to proceed. Returns `{ reconciled, pending }`.
     */
    reconcilePendingSupersedes(options = {}) {
        let reconciled = 0;
        for (const rec of this.executor.pendingSupersedes()) {
            if (rec.supersededBy === undefined)
                continue;
            const noticeId = `supersede-notice:${rec.operationId}`;
            const noticeText = `Superseded by ticket ${rec.supersededBy.ticketId} (${rec.supersededBy.sharedRef}) by ${rec.actor}: ${rec.reason}`;
            const stopReason = `superseded by ${rec.supersededBy.ticketId} (${rec.supersededBy.sharedRef}): ${rec.reason}`;
            try {
                const oldTicket = this.store.tickets.get(rec.ticketId);
                if (oldTicket !== undefined && oldTicket.ended === undefined) {
                    this.store.atomic(() => {
                        const live = this.store.tickets.get(rec.ticketId);
                        if (live === undefined || live.ended !== undefined)
                            return;
                        if (!live.inputs.some(i => i.id === noticeId)) {
                            live.inputs.push(authoredNote({ id: noticeId, kind: 'note', text: noticeText, at: rec.at }, 'host'));
                            this.store.tickets.save(live);
                        }
                        this.engine.stopTicket(rec.ticketId, stopReason);
                    });
                }
            }
            catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                this.executor.recordSupersedeReconcileError(rec.operationId, msg);
                this.d.logger.warn('superagent: supersede alignment for %s pending: %s', rec.operationId, msg);
                continue;
            }
            const done = this.executor.markSupersedeCompleted(rec.operationId, this.now());
            if (!done.ok) {
                this.d.logger.warn('superagent: supersede completion mark for %s failed: %s', rec.operationId, done.error);
                continue;
            }
            if (rec.supersededBy.member !== undefined)
                this.named.assigned(rec.supersededBy.ticketId);
            reconciled += 1;
        }
        const pending = this.executor.pendingSupersedes().length;
        if (options.launchPending !== false && pending === 0 && reconciled > 0) {
            for (const ticket of this.store.tickets.open()) {
                const latest = ticket.assignments.at(-1);
                if (latest !== undefined && latest.state === 'pending' && this.executor.list().every(b => b.assignmentId !== latest.id))
                    this.executor.start(ticket, latest);
            }
            this.executor.launch();
        }
        return { reconciled, pending };
    }
    /**
     * #965 T08 Rule B: owner-authorized supersede with a single authoritative commit point (`executor.json` record written
     * as `committed-pending-reconcile`) followed by idempotent forward alignment (`reconcilePendingSupersedes`). Pre-commit
     * failures preserve original state; post-commit alignment blocks all scheduling until converged to `completed`.
     */
    supersedeTicket(input) {
        const operationId = typeof input.operationId === 'string' ? input.operationId.trim() : '';
        if (operationId === '')
            return { ok: false, code: 'operation-id', error: 'operation_id is required for idempotent supersede' };
        const oldTicketId = typeof input.oldTicketId === 'string' ? input.oldTicketId.trim() : '';
        const newTicketId = typeof input.newTicketId === 'string' ? input.newTicketId.trim() : '';
        if (oldTicketId === '' || newTicketId === '')
            return { ok: false, code: 'ticket', error: 'old_ticket_id and new_ticket_id are required' };
        if (oldTicketId === newTicketId)
            return { ok: false, code: 'same-ticket', error: 'old_ticket_id and new_ticket_id must be distinct tickets' };
        const oldRun = typeof input.oldRun === 'string' ? input.oldRun.trim() : '';
        if (oldRun === '')
            return { ok: false, code: 'old-run-required', error: 'old_run is required to bind supersede to the exact execution generation' };
        const sharedRef = typeof input.sharedRef === 'string' ? input.sharedRef.trim() : '';
        if (sharedRef === '')
            return { ok: false, code: 'shared-ref', error: 'shared_ref (shared PR/issue/branch reference) is required' };
        const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
        if (reason === '')
            return { ok: false, code: 'reason', error: 'a non-empty reason is required for auditable supersede' };
        const approval = typeof input.approval === 'string' && input.approval.trim() !== '' ? clip(input.approval.trim(), 200) : undefined;
        let priority;
        if (input.priority !== undefined) {
            if (input.priority !== 'normal' && input.priority !== 'priority') {
                return { ok: false, code: 'priority', error: 'priority must be "normal" or "priority"' };
            }
            priority = input.priority;
        }
        const existing = this.executor.slotReleaseByOperation(operationId);
        if (existing !== undefined) {
            if (existing.kind === 'supersede'
                && existing.ticketId === oldTicketId
                && existing.supersededBy?.ticketId === newTicketId
                && existing.supersededBy?.sharedRef === sharedRef
                && existing.run === oldRun) {
                if (existing.status === 'committed-pending-reconcile') {
                    this.reconcilePendingSupersedes();
                }
                const refreshed = this.executor.slotReleaseByOperation(operationId) ?? existing;
                return {
                    ok: true,
                    idempotent: true,
                    committed: true,
                    status: refreshed.status,
                    reconciled: refreshed.status === 'completed',
                    superseded: false,
                    released_slot: false,
                    old_ticket_id: oldTicketId,
                    new_ticket_id: newTicketId,
                    record: refreshed,
                    slot: this.executor.slotStateOf(refreshed.member),
                };
            }
            return { ok: false, code: 'operation-conflict', error: `operation_id ${operationId} was already committed for ${existing.kind} on ticket ${existing.ticketId}` };
        }
        if (this.executor.hasPendingReconcile()) {
            return { ok: false, code: 'reconcile-blocked', error: 'an earlier committed supersede is still awaiting reconciliation; align it before starting another' };
        }
        const oldTicket = this.store.tickets.get(oldTicketId);
        if (oldTicket === undefined || oldTicket.ended !== undefined) {
            return { ok: false, code: 'old-ticket-not-open', error: `old ticket ${oldTicketId} is unknown or already ended` };
        }
        const newTicket = this.store.tickets.get(newTicketId);
        if (newTicket === undefined || newTicket.ended !== undefined) {
            return { ok: false, code: 'new-ticket-not-open', error: `new ticket ${newTicketId} is unknown or already ended` };
        }
        const newLatest = newTicket.assignments.at(-1);
        const newBindings = this.executor.list().filter(b => b.ticketId === newTicketId);
        if (newBindings.some(b => b.card === 'sending' || b.card === 'unknown')) {
            return { ok: false, code: 'assignment-in-flight', error: 'new ticket assignment card is already in flight' };
        }
        if (newLatest === undefined || newLatest.state !== 'pending' || newBindings.length > 0) {
            return { ok: false, code: 'new-ticket-not-queued', error: 'replacement ticket must be waiting (pre-dispatch queued) before supersede' };
        }
        if (this.deliverables.hasPendingTicket(oldTicketId)) {
            return { ok: false, code: 'delivery-unconfirmed', error: 'old ticket has an unconfirmed deliverable intent; reconcile before superseding' };
        }
        const activeOld = this.executor.list().find(b => b.ticketId === oldTicketId && this.executor.bindingOf(b.member) === b);
        if (activeOld !== undefined) {
            const turn = this.turnOf(activeOld.member);
            if (turn === undefined) {
                return { ok: false, code: 'turn-state-unknown', error: `member ${this.displayName(activeOld.member)} turn state is unknown on old ticket ${oldTicketId}` };
            }
            if (!turn.quiet) {
                return { ok: false, code: 'background-jobs-active', error: `member ${this.displayName(activeOld.member)} still has background jobs running on old ticket ${oldTicketId}` };
            }
        }
        let member;
        const newRepo = this.executor.repoOfTicket(newTicketId);
        const newExcluded = this.credentialExcluded(newTicketId);
        if (input.member !== undefined) {
            if (typeof input.member !== 'string' || input.member.trim() === '') {
                return { ok: false, code: 'member', error: 'member must be a non-empty qualified seat identifier/name' };
            }
            const resolved = this.resolveMember(input.member);
            if (resolved === undefined)
                return { ok: false, code: 'member', error: `no such qualified member: ${input.member}. ${this.memberListLine()}` };
            if (newExcluded.includes(resolved)) {
                return { ok: false, code: 'excluded', error: `${this.displayName(resolved)} is excluded from replacement ticket ${newTicketId}` };
            }
            if (newRepo !== undefined && this.settingsValue.repos[resolved] !== newRepo) {
                return { ok: false, code: 'member-repo-mismatch', error: `${this.displayName(resolved)} is not qualified for repository ${newRepo}` };
            }
            member = resolved;
        }
        else {
            const existingNamed = this.executor.memberOfTicket(newTicketId);
            if (existingNamed?.named === true) {
                if (!this.settings.members.includes(existingNamed.member) || newExcluded.includes(existingNamed.member) || (newRepo !== undefined && this.settingsValue.repos[existingNamed.member] !== newRepo)) {
                    return { ok: false, code: 'no-qualified-seat', error: `named seat ${this.displayName(existingNamed.member)} is not qualified for replacement ticket ${newTicketId}` };
                }
            }
            else {
                const eligible = this.settings.members.filter(m => !newExcluded.includes(m) && (newRepo === undefined || this.settingsValue.repos[m] === newRepo));
                if (eligible.length === 0) {
                    return { ok: false, code: 'no-qualified-seat', error: `no qualified seat is available in the team for replacement ticket ${newTicketId}` };
                }
            }
        }
        const clippedReason = clip(reason, 1_000);
        const applied = this.executor.applySupersede({
            operationId,
            oldTicketId,
            oldRun,
            newTicketId,
            sharedRef: clip(sharedRef, 300),
            reason: clippedReason,
            actor: input.actor,
            ...(approval !== undefined ? { approval } : {}),
            ...(member !== undefined ? { member } : {}),
            ...(priority !== undefined ? { priority } : {}),
            at: this.now(),
        });
        if (!applied.ok)
            return applied;
        // Forward idempotent alignment: until status reaches 'completed', scheduling stays strictly blocked.
        this.reconcilePendingSupersedes();
        const finalRecord = this.executor.slotReleaseByOperation(operationId) ?? applied.record;
        const aligned = finalRecord.status === 'completed';
        if (aligned) {
            if (member !== undefined)
                this.named.assigned(newTicketId);
            this.executor.launch();
        }
        return {
            ok: true,
            committed: true,
            status: finalRecord.status,
            reconciled: aligned,
            ...(aligned ? {} : { retry_reconcile: true }),
            superseded: true,
            idempotent: false,
            released_slot: applied.releasedSlot,
            old_ticket_id: oldTicketId,
            new_ticket_id: newTicketId,
            record: finalRecord,
            ...(applied.audit !== undefined ? { audit: applied.audit } : {}),
            slot: this.executor.slotStateOf(finalRecord.member),
            queue: this.queueOf(newTicketId) ?? null,
            queue_ahead: this.executor.queueAhead(newTicketId) ?? null,
        };
    }
    /** #1438: whether a member session is currently loaded (never wakes or loads a dormant session; remote members count as loaded). */
    isMemberSessionLoaded(member) {
        if (member.includes('@'))
            return true;
        if (this.d.sessionLoaded !== undefined)
            return this.d.sessionLoaded(member);
        if (this.d.sessionBusy !== undefined)
            return this.d.sessionBusy(member) !== undefined;
        if (this.d.memberTurn !== undefined)
            return this.d.memberTurn(member) !== undefined;
        return true;
    }
    /** Whether a member has a runtime now: one that sleeps is counted as loaded elsewhere, since work wakes it, but it runs nothing. */
    hasRuntime(member) { return this.isMemberSessionLoaded(member) && this.d.asleep?.(member) !== true; }
    /**
     * #1438: idempotently align every committed stale-assignment record (`committed-pending-reconcile`) with the ticket
     * store without ending the ticket or waking the member session.
     */
    reconcilePendingStaleAssignments(options = {}) {
        let reconciled = 0;
        const unloadedMembers = new Set();
        for (const rec of this.executor.pendingStaleAssignments()) {
            const endedReason = rec.endedReason === 'superseded' ? 'superseded' : 'stale';
            const noticeId = `stale-assignment-notice:${rec.operationId}`;
            const noticeText = `[superagent] ${rec.actor} 于 ${rec.at} 结束了停滞/静默指派 ${rec.assignmentId}（成员 ${this.displayName(rec.member)}，run ${rec.run}，endedReason=${endedReason}，原因：${clip(rec.reason, 300)}）。仅结束本次指派并释放执行位，未唤醒成员会话，工单状态另行决定。`;
            try {
                const liveTicket = this.store.tickets.get(rec.ticketId);
                if (liveTicket !== undefined && liveTicket.ended === undefined) {
                    this.store.atomic(() => {
                        const live = this.store.tickets.get(rec.ticketId);
                        if (live === undefined || live.ended !== undefined)
                            return;
                        let changed = false;
                        const assignment = live.assignments.find(a => a.id === rec.assignmentId);
                        if (assignment !== undefined && assignment.state !== 'ended') {
                            assignment.state = 'ended';
                            assignment.endedAt = rec.at;
                            assignment.endedReason = endedReason;
                            live.updatedAt = rec.at;
                            changed = true;
                        }
                        if (!live.inputs.some(i => i.id === noticeId)) {
                            live.inputs.push(authoredNote({ id: noticeId, kind: 'note', text: noticeText, at: rec.at }, 'host'));
                            changed = true;
                        }
                        if (changed)
                            this.store.tickets.save(live);
                    });
                }
            }
            catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                this.executor.recordStaleAssignmentReconcileError(rec.operationId, msg);
                this.d.logger.warn('superagent: stale-assignment alignment for %s pending: %s', rec.operationId, msg);
                continue;
            }
            const done = this.executor.markStaleAssignmentCompleted(rec.operationId, this.now());
            if (!done.ok) {
                this.d.logger.warn('superagent: stale-assignment completion mark for %s failed: %s', rec.operationId, done.error);
                continue;
            }
            if (!this.isMemberSessionLoaded(rec.member)) {
                unloadedMembers.add(rec.member);
                this.executor.markDormantUnloaded(rec.member);
            }
            reconciled += 1;
        }
        if (reconciled > 0) {
            for (const member of this.settings.members) {
                if (!this.isMemberSessionLoaded(member))
                    unloadedMembers.add(member);
            }
        }
        const pending = this.executor.pendingStaleAssignments().length;
        if (options.launchPending !== false && pending === 0 && reconciled > 0 && !this.executor.hasPendingReconcile()) {
            for (const ticket of this.store.tickets.open()) {
                const latest = ticket.assignments.at(-1);
                if (latest !== undefined && latest.state === 'pending' && this.executor.list().every(b => b.assignmentId !== latest.id))
                    this.executor.enqueueWaiting(ticket, latest);
            }
            this.executor.launch(unloadedMembers.size > 0 ? { skipMembers: unloadedMembers } : undefined);
        }
        return { reconciled, pending, unloadedMembers: [...unloadedMembers] };
    }
    /**
     * #1438: owner-only action to end a running assignment whose bound member session is not loaded (dormant) or has been
     * silent past `STALE_ASSIGNMENT_SILENT_MINUTES` with no active turn. Never wakes or loads the member session, leaves the
     * ticket's own open/closed fate untouched, frees the execution slot, consumes the run, and writes an auditable record.
     */
    endStaleAssignment(input) {
        const operationId = typeof input.operationId === 'string' ? input.operationId.trim() : '';
        if (operationId === '')
            return { ok: false, code: 'operation-id', error: 'operation_id is required for idempotent end-stale-assignment' };
        const ticketId = typeof input.ticketId === 'string' ? input.ticketId.trim() : '';
        if (ticketId === '')
            return { ok: false, code: 'ticket', error: 'ticket_id is required' };
        const run = typeof input.run === 'string' ? input.run.trim() : '';
        if (run === '')
            return { ok: false, code: 'run-required', error: 'run is required to bind end-stale-assignment to the exact execution generation' };
        const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
        if (reason === '')
            return { ok: false, code: 'reason', error: 'a non-empty reason is required for auditable end-stale-assignment' };
        let endedReason = 'stale';
        if (input.endedReason !== undefined) {
            if (input.endedReason !== 'stale' && input.endedReason !== 'superseded') {
                return { ok: false, code: 'ended-reason', error: 'ended_reason must be "stale" or "superseded"' };
            }
            endedReason = input.endedReason;
        }
        const approval = typeof input.approval === 'string' && input.approval.trim() !== '' ? clip(input.approval.trim(), 200) : undefined;
        const force = input.force === true;
        const existing = this.executor.slotReleaseByOperation(operationId);
        if (existing !== undefined) {
            if (existing.kind === 'stale-assignment'
                && existing.ticketId === ticketId
                && existing.run === run
                && (existing.endedReason ?? 'stale') === endedReason
                && (existing.force === true) === force) {
                if (existing.status === 'committed-pending-reconcile') {
                    this.reconcilePendingStaleAssignments();
                }
                const refreshed = this.executor.slotReleaseByOperation(operationId) ?? existing;
                return {
                    ok: true,
                    idempotent: true,
                    committed: true,
                    status: refreshed.status,
                    reconciled: refreshed.status === 'completed',
                    ended: false,
                    released_slot: false,
                    ticket_id: ticketId,
                    assignment_id: refreshed.assignmentId,
                    run: refreshed.run,
                    ended_reason: refreshed.endedReason ?? 'stale',
                    member: this.displayName(refreshed.member),
                    member_loaded: this.hasRuntime(refreshed.member),
                    record: refreshed,
                    slot: this.executor.slotStateOf(refreshed.member),
                };
            }
            return { ok: false, code: 'operation-conflict', error: `operation_id ${operationId} was already committed for ${existing.kind} on ticket ${existing.ticketId}` };
        }
        if (this.executor.hasPendingReconcile()) {
            return { ok: false, code: 'reconcile-blocked', error: 'an earlier committed slot reconciliation is still pending; align it before starting another' };
        }
        const ticket = this.store.tickets.get(ticketId);
        if (ticket === undefined || ticket.ended !== undefined) {
            return { ok: false, code: 'ticket-not-open', error: `ticket ${ticketId} is unknown or already ended` };
        }
        const found = this.executor.findBindingForTicket(ticketId);
        if (found === undefined) {
            const consumed = this.executor.isRunConsumed(run);
            if (consumed !== undefined) {
                return { ok: false, code: 'run-already-consumed', error: `run ${run} was already consumed (${consumed.kind})` };
            }
            return { ok: false, code: 'not-bound', error: `ticket ${ticketId} has no running assignment binding to end` };
        }
        const liveRun = runOf(found.binding);
        if (run !== liveRun) {
            return { ok: false, code: 'stale-run', error: `expected run ${run} does not match live run ${liveRun} of ticket ${ticketId}` };
        }
        const liveConsumed = this.executor.isRunConsumed(liveRun);
        if (liveConsumed !== undefined) {
            return { ok: false, code: 'run-already-consumed', error: `run ${liveRun} of ticket ${ticketId} was already consumed (${liveConsumed.kind})` };
        }
        const assignment = ticket.assignments.find(a => a.id === found.binding.assignmentId);
        if (assignment === undefined || assignment.state === 'ended') {
            return { ok: false, code: 'assignment-not-running', error: `assignment ${found.binding.assignmentId} of ticket ${ticketId} is already ended` };
        }
        if (found.binding.card !== undefined || found.binding.deferredAssign === true) {
            return { ok: false, code: 'assignment-in-flight', error: 'assignment card is still in flight, deferred, or awaiting reconciliation' };
        }
        if (this.deliverables.hasPendingTicket(ticketId)) {
            return { ok: false, code: 'delivery-unconfirmed', error: 'ticket has an unconfirmed deliverable intent; reconcile before ending the assignment' };
        }
        const member = found.binding.member;
        const memberLoaded = this.hasRuntime(member);
        let activeTurnToCancel = false;
        let hasActiveTurn = false;
        if (memberLoaded) {
            const busy = this.d.sessionBusy?.(member);
            if (busy === true || this.openTurns.has(member) || (this.stoppingTurns.get(member)?.length ?? 0) > 0) {
                hasActiveTurn = true;
                if (!force) {
                    return { ok: false, code: 'active-turn', error: `member ${this.displayName(member)} is loaded with an active turn; pass force=true to end the assignment and cancel the active turn` };
                }
                // #1438 review: only cancel when the host itself attributes the current turn to this ticket and run.
                // A loaded member can be busy with a personal (non-superagent) turn; `activeTurnRunOf` is undefined then
                // and cancelling would interrupt work that is not this assignment's. Unknown attribution never cancels.
                const attributedRun = this.activeTurnRunOf(member, ticketId);
                activeTurnToCancel = attributedRun !== undefined && attributedRun === run;
            }
            const turn = this.d.memberTurn !== undefined ? this.turnOf(member) : undefined;
            if ((this.d.memberTurn !== undefined && turn === undefined) || (busy === undefined && turn === undefined)) {
                return { ok: false, code: 'turn-state-unknown', error: `member ${this.displayName(member)} turn state is unknown; stale assignment cannot be ended` };
            }
            if ((turn !== undefined && !turn.quiet) || this.executor.hasBackground(member)) {
                return { ok: false, code: 'background-jobs-active', error: `member ${this.displayName(member)} still has background jobs running; stale assignment cannot be ended` };
            }
            const hostActivityTimes = [
                assignment.startedAt,
                assignment.deliveredAt,
                assignment.idleAt,
                assignment.report?.at,
                ticket.updatedAt,
            ].map(v => (typeof v === 'string' ? Date.parse(v) : Number.NaN)).filter(ms => Number.isFinite(ms));
            const activityTimes = hostActivityTimes.length > 0
                ? hostActivityTimes
                : [Date.parse(found.binding.at)].filter(ms => Number.isFinite(ms));
            const lastActivityMs = activityTimes.length > 0 ? Math.max(...activityTimes) : Number.NaN;
            const nowMs = Date.parse(this.now());
            const silentMs = Number.isFinite(lastActivityMs) && Number.isFinite(nowMs) ? nowMs - lastActivityMs : -1;
            if (!force && silentMs < STALE_ASSIGNMENT_SILENT_MINUTES * 60_000) {
                const silentMin = Math.max(0, Math.floor(silentMs / 60_000));
                return { ok: false, code: 'not-stale', error: `member ${this.displayName(member)} is loaded and has been silent for ${silentMin}m (threshold ${STALE_ASSIGNMENT_SILENT_MINUTES}m)` };
            }
        }
        const applied = this.executor.applyEndStaleAssignment({
            operationId,
            ticketId,
            run,
            reason: clip(reason, 1_000),
            endedReason,
            actor: input.actor,
            ...(approval !== undefined ? { approval } : {}),
            memberLoaded,
            ...(force ? { force: true } : {}),
            at: this.now(),
        });
        if (!applied.ok)
            return applied;
        if (activeTurnToCancel && this.d.cancelTurn?.(member) === true) {
            this.executor.markStaleAssignmentStopping(member, ticketId, run);
            this.executor.recordStaleAssignmentCancel(operationId, true);
        }
        else if (hasActiveTurn) {
            this.executor.recordStaleAssignmentCancel(operationId, false);
        }
        if (!memberLoaded) {
            this.openTurns.delete(member);
            this.stoppingTurns.delete(member);
            this.unnumberedTurnRuns.delete(member);
            this.turnRuns.delete(member);
        }
        this.reconcilePendingStaleAssignments();
        const finalRecord = this.executor.slotReleaseByOperation(operationId) ?? applied.record;
        const aligned = finalRecord.status === 'completed';
        return {
            ok: true,
            committed: true,
            status: finalRecord.status,
            reconciled: aligned,
            ...(aligned ? {} : { retry_reconcile: true }),
            ended: true,
            idempotent: false,
            released_slot: applied.releasedSlot,
            ticket_id: ticketId,
            assignment_id: finalRecord.assignmentId,
            run: finalRecord.run,
            ended_reason: finalRecord.endedReason ?? endedReason,
            member: this.displayName(finalRecord.member),
            member_loaded: memberLoaded,
            record: finalRecord,
            slot: this.executor.slotStateOf(finalRecord.member),
        };
    }
    /** What a rule set holds now, in the shape a proposal for it takes. */
    rulePatch(scope, value) {
        if (scope === 'team')
            return { rules: value };
        if (scope === 'dispatch')
            return { dispatch: value };
        const member = scope.slice('member:'.length);
        const pool = new Set(this.pool());
        return { profiles: { ...Object.fromEntries(Object.entries(this.settingsValue.profiles).filter(([id]) => pool.has(id))), [member]: value } };
    }
    /** #967 G2/G3: whether structured consent is enabled for rules apply on this host. */
    get structuredConsentEnabled() {
        return this.d.structuredConsent === true && this.d.consentGate !== undefined;
    }
    /** File a proposal: checked as a write would be, and nothing changes (design D8). */
    proposeRules(scope, by, value, reason) {
        const checked = parseSettings(this.rulePatch(scope, value), this.settings);
        if (!checked.ok)
            return { ok: false, code: 'invalid', error: checked.error };
        const proposal = this.ruleChanges.propose(scope, by, value, clip(reason.trim(), 1_000), Date.parse(this.now()));
        let consentHash;
        if (this.d.structuredConsent === true && this.d.consentGate !== undefined) {
            const kind = scope.startsWith('member:') ? 'member-rules' : 'router-rules';
            consentHash = consentPayloadHash(kind, proposal.id, { scope, by, base: proposal.base, value: proposal.value, reason: proposal.reason });
            this.d.consentGate.register({
                kind,
                proposalId: proposal.id,
                contentHash: consentHash,
                session: by,
                summary: `${scope}: ${proposal.reason || 'rule change'}`,
                preview: JSON.stringify(proposal.value, null, 2),
            });
        }
        return {
            ok: true,
            scope,
            proposal_id: proposal.id,
            revision: proposal.base,
            ...(consentHash !== undefined ? { consentHash } : {}),
            next: consentHash !== undefined
                ? 'Structured consent registered (bound to content hash). Wait for the owner to confirm in the UI before calling the apply tool.'
                : 'Show the owner the text and wait. It applies only after the owner has replied to you, with the apply tool.',
        };
    }
    /** Apply a proposal once the person has spoken after it (design D9), or via structured consent (#967 G2/G3). */
    applyRules(scope, by, person) {
        const useStructured = this.d.structuredConsent === true && this.d.consentGate !== undefined;
        if (!useStructured && person === undefined)
            return { ok: false, code: 'not-the-owner', error: 'this applies only in a turn answering the owner\'s own message' };
        const proposal = this.ruleChanges.pending(scope);
        if (proposal === undefined || proposal.by !== by)
            return { ok: false, code: 'no-proposal', error: 'there is no proposal of yours for this rule set' };
        // Default-off path keeps its original refusal order: not-yet is checked before stale and invalid.
        if (!useStructured && person.atMs <= proposal.atMs)
            return { ok: false, code: 'not-yet', error: 'the owner has not replied since this proposal: show it to them and wait' };
        if (this.ruleChanges.revision(scope) !== proposal.base)
            return { ok: false, code: 'stale', error: 'this rule set changed after the proposal: read it again and propose afresh', revision: this.ruleChanges.revision(scope) };
        const parsed = parseSettings(this.rulePatch(scope, proposal.value), this.settings);
        if (!parsed.ok)
            return { ok: false, code: 'invalid', error: parsed.error };
        let auditMessage;
        const consentKind = scope.startsWith('member:') ? 'member-rules' : 'router-rules';
        if (useStructured) {
            const currentHash = consentPayloadHash(consentKind, proposal.id, { scope, by, base: proposal.base, value: proposal.value, reason: proposal.reason });
            // #967 S1 review: a proposal from before the gate was on (or whose record was lost) gets a pending record to confirm.
            this.d.consentGate.ensurePending({ kind: consentKind, proposalId: proposal.id, contentHash: currentHash, session: by, summary: `${scope}: ${proposal.reason || 'rule change'}`, preview: JSON.stringify(proposal.value, null, 2) });
            const claimed = this.d.consentGate.claim(consentKind, proposal.id, currentHash);
            if (!claimed.ok)
                return { ok: false, code: claimed.code, error: claimed.error };
            auditMessage = `owner UI confirmation (${claimed.record.decidedBy ?? 'browser-owner'}) hash ${currentHash.slice(0, 12)}`;
        }
        else {
            auditMessage = clip(person.text, 1_000);
        }
        const before = policyVersion(this.settingsValue);
        const previous = this.settings;
        try {
            this.writeSettings(parsed.settings);
            this.ruleChanges.applied(scope, { at: this.now(), by, reason: proposal.reason, message: auditMessage });
        }
        catch (error) {
            if (useStructured)
                this.d.consentGate.markUncertain(consentKind, proposal.id, String(error?.message ?? error));
            throw error;
        }
        if (useStructured)
            this.d.consentGate.complete(consentKind, proposal.id);
        const after = policyVersion(parsed.settings);
        if (before !== after)
            this.engine.policyChanged(before, after, policyEffects(previous, this.settings, this.store.tickets.open()));
        this.pass();
        return { ok: true, scope, revision: this.ruleChanges.revision(scope) };
    }
    /** File the person's own message as their request, once (design D12). */
    requestForPerson(person) {
        const existing = this.ruleChanges.requestOf(person.id);
        if (existing !== undefined)
            return { ok: true, trigger_id: existing, reused: true };
        const filed = this.request(person.text);
        if (!filed.ok)
            return { ok: false, code: 'refused', error: filed.error };
        this.ruleChanges.recordRequest(person.id, filed.triggerId);
        return { ok: true, trigger_id: filed.triggerId, thread: filed.thread };
    }
    /** What an observer or a member filed that is still undecided or on an open ticket. */
    proposerOpen(actor) {
        const ids = new Set();
        for (const thread of this.store.threads.active())
            for (const id of [...thread.pending, ...(thread.evaluating?.triggerIds ?? [])])
                ids.add(id);
        for (const ticket of this.store.tickets.where(t => t.ended === undefined && t.mandate?.actor.id === actor))
            for (const id of ticket.origin?.triggerIds ?? [])
                ids.add(id);
        return [...ids].flatMap(id => { const t = this.store.triggers.get(id); return t !== undefined && t.actor.source === 'workbench' && t.actor.id === actor ? [t] : []; });
    }
    /** File an observer's own request (design D15). It reaches the router as any request does; the host only keeps a loop from flooding it. */
    requestForObserver(session, text) {
        if (!this.isObserver(session))
            return { ok: false, code: 'not-observer', error: 'a2a_ticket_request serves only the sessions on this team created under the observer preset' };
        const filed = this.fileProposal(observerActor(session), text, { observer: session });
        if (filed.ok === true) {
            const at = Date.parse(this.now());
            this.healthReminders.observerActed(session, text, at);
            this.questionGate.acted(session, text, at);
            this.assistantEventsSettle(session, text);
        }
        return filed;
    }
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
    requestForMember(member, text, remote = false) {
        if (!remote && this.isObserver(member))
            return this.requestForObserver(member, text);
        const known = remote ? this.settings.remoteMembers.some(r => r.ref === member && r.platform !== PI_PLATFORM) : this.settings.members.includes(member);
        if (!known)
            return { ok: false, code: 'not-member', error: 'a2a_ticket_request serves only the members and observers of this team' };
        return this.fileProposal(memberActor(member), text, { member });
    }
    /** One agent's request (D15–D17, #717): an identical open text returns the same request, and at most OBSERVER_OPEN_MAX stay open. */
    fileProposal(actor, text, via) {
        const open = this.proposerOpen(actor);
        const repeated = open.find(t => t.text === text.trim());
        if (repeated !== undefined)
            return { ok: true, trigger_id: repeated.id, reused: true };
        if (open.length >= OBSERVER_OPEN_MAX)
            return { ok: false, code: 'too-many-open', error: `you already have ${String(open.length)} requests open; wait for one to end before filing another` };
        const filed = this.request(text, undefined, via);
        if (!filed.ok)
            return { ok: false, code: 'refused', error: filed.error };
        return { ok: true, trigger_id: filed.triggerId, thread: filed.thread };
    }
    /** #717, member host side: a served member's proposal goes to the team host it serves, signed, as its reports do. */
    async forwardProposal(member, text) {
        const serves = this.settingsValue.serves;
        if (serves === undefined || !serves.members.includes(member) || this.d.signedPost === undefined || this.d.handleOf === undefined)
            return { ok: false, code: 'not-member', error: 'this session serves no team' };
        try {
            return await this.d.signedPost(serves.url, '/a2a/superagent-team', { op: 'ticket-request', member: this.d.handleOf(member), report: { text } });
        }
        catch (error) {
            return { ok: false, code: 'unreachable', error: String(error).slice(0, 200) };
        }
    }
    /**
     * Stage a session's files for a card it raises (decision cards C8).
     * @param session - the proposing session, whose workspace relative paths are read from.
     * @param paths - the files; none is fine.
     * @returns the staged files, or why not.
     */
    stageCardFiles(session, paths) {
        const list = Array.isArray(paths) ? paths.map(p => String(p).trim()).filter(p => p !== '') : [];
        if (list.length === 0)
            return { ok: true, files: [] };
        if (list.length > DECISION_FILES_MAX)
            return { ok: false, code: 'files', error: `a card carries at most ${String(DECISION_FILES_MAX)} files` };
        const canvas = this.settings.canvas;
        if (this.d.stageFiles === undefined || canvas === undefined)
            return { ok: false, code: 'files', error: 'this host cannot put files on a card' };
        return this.d.stageFiles(session, list, canvas);
    }
    /** #971: whether `a2a_assistant_decision_propose` is offered to this session (personal-assistant seat + owner switch on). */
    assistantCardProposeOffered(session) { return this.isAssistant(session) && this.settingsValue.assistantCardPropose === true; }
    /**
     * #971: raise a personal-assistant confirmation card (`source: 'assistant'`). Pushed to the market with
     * `proposer_kind: 'assistant'` and the seat's stable `seat_id` so the market routes it exclusively to the assigned
     * person and verifies `live.source === card.proposer_kind`. Stays outside team tickets and observer/auto-approve rules.
     */
    proposeAssistantDecision(by, question, spec, reason) {
        if (!this.isAssistant(by))
            return { ok: false, code: 'not-assistant', error: 'only a personal-assistant seat may raise an assistant confirmation card' };
        if (!this.assistantCardProposeOffered(by))
            return { ok: false, code: 'not-granted', error: 'assistantCardPropose is off in this team settings' };
        if (needsInput(spec))
            return { ok: false, code: 'inputs', error: 'assistant confirmation cards take no inputs' };
        if (reason.trim() === '')
            return { ok: false, code: 'reason', error: 'a confirmation card needs reason' };
        this.named.syncSeats();
        const out = this.decisions.propose({ source: 'assistant', by, question, reason: reason.trim(), spec, at: this.now() });
        if (!out.ok)
            return out;
        const seatId = this.named.seatIdOf(by);
        return { ...out, source: 'assistant', ...(seatId !== undefined ? { seat_id: seatId } : {}) };
    }
    /** Raise a card of the router's or an observer's own (decision cards C2, C8; #1125 supersede + ticket linkage). */
    proposeDecision(source, by, question, spec, reason, files, options) {
        if (source === 'observer')
            this.named.syncSeats();
        const relatedTicketId = typeof options?.relatedTicketId === 'string' && options.relatedTicketId.trim() !== '' ? options.relatedTicketId.trim() : undefined;
        if (relatedTicketId === undefined && spec.options.includes(UNBIND_OPTION) && (options?.supersedes === undefined || this.decisions.get(options.supersedes)?.relatedTicketId === undefined)) {
            return { ok: false, code: 'ticket', error: `the option ${UNBIND_OPTION} acts on a ticket: give ticket_id` };
        }
        if (relatedTicketId !== undefined) {
            const ticket = this.store.tickets.get(relatedTicketId);
            if (ticket === undefined || ticket.ended !== undefined)
                return { ok: false, code: 'ticket', error: 'ticket_id must name an open ticket of this team' };
        }
        const seatId = this.named.seatIdOf(by);
        const observerTarget = source === 'observer' && this.isObserver(by) && seatId !== undefined
            ? { kind: 'observer-receipt', session: by, seatId }
            : source === 'router' && by === this.settingsValue.router ? { kind: 'router-receipt', session: by } : undefined;
        const at = this.now();
        const out = this.decisions.propose({
            source, by, question, spec, at,
            ...(observerTarget !== undefined ? { observerTarget } : {}),
            ...(reason !== undefined && reason.trim() !== '' ? { reason: reason.trim() } : {}),
            ...(files !== undefined ? { files } : {}),
            ...(options?.supersedes !== undefined ? { supersedes: options.supersedes } : {}),
            ...(relatedTicketId !== undefined ? { relatedTicketId } : {}),
        });
        // R7a: an observer's card that names a health problem it was told about counts as acting on it.
        if (out.ok && source === 'observer') {
            const atMs = Date.parse(at);
            this.healthReminders.observerActed(by, `${question}\n${reason ?? ''}`, atMs);
            this.questionGate.acted(by, `${question}\n${reason ?? ''}`, atMs);
            this.assistantEventsSettle(by, `${question}\n${reason ?? ''}`);
        }
        // #1125: when a new card supersedes an earlier card, push a stop-hand note to every open ticket referencing the old card.
        if (out.ok && out.superseded !== undefined) {
            const oldCard = this.decisions.get(out.superseded);
            if (oldCard !== undefined) {
                const why = reason !== undefined && reason.trim() !== '' ? `（${reason.trim().slice(0, 200)}）` : '';
                const notified = this.notifyCardHolders(oldCard, `card-notice:superseded:${oldCard.id}:${out.id}`, `[决策卡停手注] 卡 ${oldCard.id} 已被 ${out.id} 取代${why}，停止按 ${oldCard.id} 执行，请先用 a2a_ticket_read kind=card card_id=${out.id} 核对新卡状态。`, at);
                if (notified.length > 0)
                    return { ...out, notifiedTickets: notified };
            }
        }
        return out;
    }
    /**
     * #1125 S3: validate structured `decision_cards` passed on accept / attach / split.
     * Each entry must reference an existing team (`router` or `observer`) decision card in this team's DecisionBook.
     */
    validateDecisionCards(raw) {
        if (raw === undefined)
            return { ok: true, ids: [] };
        if (!Array.isArray(raw) || raw.length === 0 || raw.length > 16) {
            return { ok: false, code: 'decision_cards', error: 'decision_cards must be a non-empty array of 1–16 team decision card IDs' };
        }
        if (!this.decisions.observerStorageReady) {
            return { ok: false, code: 'decision_cards', error: 'decision book unavailable; cannot verify decision_cards' };
        }
        const ids = [];
        const seen = new Set();
        for (const entry of raw) {
            if (typeof entry !== 'string' || entry.trim() === '') {
                return { ok: false, code: 'decision_cards', error: 'every entry in decision_cards must be a non-empty card ID string' };
            }
            const id = entry.trim();
            if (seen.has(id))
                continue;
            const card = this.decisions.get(id);
            if (card === undefined) {
                return { ok: false, code: 'decision_cards', error: `unknown decision card in decision_cards: ${id}` };
            }
            if (card.source !== 'router' && card.source !== 'observer') {
                return { ok: false, code: 'decision_cards', error: `decision_cards accepts only team (router/observer) decision cards, not ${card.source} card ${id}` };
            }
            seen.add(id);
            ids.push(id);
        }
        return { ok: true, ids };
    }
    /** #1125: match exact card ID token boundaries so short/unrelated substrings never trigger false notices. */
    static cardIdMentioned(haystack, cardId) {
        if (cardId === '' || !haystack.includes(cardId))
            return false;
        const escaped = cardId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(?:^|[^A-Za-z0-9_-])${escaped}(?:$|[^A-Za-z0-9_-])`).test(haystack);
    }
    /**
     * #1125: push an idempotent, host-authored stop-hand/status note to every open ticket linked to `card`
     * (by explicit `relatedTicketId` or by citing `card.id` / an ancestor in its `supersedes` chain), and deliver
     * immediately to any actively running assignment so the holding executor seat sees it before its next action.
     */
    notifyCardHolders(card, noticeId, noticeText, at) {
        if (card.source !== 'router' && card.source !== 'observer')
            return [];
        const lineageIds = new Set();
        const relatedIds = new Set();
        let cursor = card;
        while (cursor !== undefined && !lineageIds.has(cursor.id)) {
            lineageIds.add(cursor.id);
            if (cursor.relatedTicketId !== undefined)
                relatedIds.add(cursor.relatedTicketId);
            cursor = cursor.supersedes !== undefined ? this.decisions.get(cursor.supersedes) : undefined;
        }
        const ticketReferencesCard = (ticket) => {
            if (relatedIds.has(ticket.id))
                return true;
            // #1125 S3: explicit structured decision_cards bindings take precedence over prose scanning, including supersedes ancestors.
            const boundCards = this.executor.decisionCardsOfTicket(ticket.id);
            for (const cid of lineageIds) {
                if (boundCards.includes(cid))
                    return true;
            }
            const texts = [ticket.title];
            if (ticket.mandate !== undefined)
                texts.push(JSON.stringify(ticket.mandate));
            const triggerIds = new Set([ticket.origin.triggerId, ...ticket.origin.triggerIds]);
            for (const inp of ticket.inputs) {
                if (inp.kind === 'note')
                    texts.push(inp.text);
                else if (inp.kind === 'trigger')
                    triggerIds.add(inp.triggerId);
            }
            for (const tid of triggerIds) {
                const trig = this.store.triggers.get(tid);
                if (trig !== undefined)
                    texts.push(trig.text);
            }
            for (const cid of lineageIds) {
                if (texts.some(t => SuperagentHost.cardIdMentioned(t, cid)))
                    return true;
            }
            return false;
        };
        const notified = [];
        const deliverTargets = [];
        for (const ticket of this.store.tickets.open()) {
            if (ticket.ended !== undefined || !ticketReferencesCard(ticket))
                continue;
            try {
                this.store.atomic(() => {
                    const live = this.store.tickets.get(ticket.id);
                    if (live === undefined || live.ended !== undefined)
                        return;
                    if (live.inputs.some(input => input.id === noticeId))
                        return;
                    live.inputs.push(authoredNote({ id: noticeId, kind: 'note', text: noticeText, at }, 'host'));
                    live.undelivered.push(noticeId);
                    live.updatedAt = at > live.updatedAt ? at : live.updatedAt;
                    this.store.tickets.save(live);
                    notified.push(live.id);
                    const running = live.assignments.find(a => a.state === 'running');
                    if (running !== undefined)
                        deliverTargets.push({ ticketId: live.id, assignmentId: running.id });
                });
            }
            catch (error) {
                this.d.logger.warn('superagent: failed to record card notice %s on ticket %s: %s', noticeId, ticket.id, String(error));
            }
        }
        for (const target of deliverTargets) {
            try {
                const fresh = this.store.tickets.get(target.ticketId);
                const assignment = fresh?.assignments.find(a => a.id === target.assignmentId && a.state === 'running');
                if (fresh !== undefined && fresh.ended === undefined && assignment !== undefined)
                    this.executor.deliver(fresh, assignment);
            }
            catch (error) {
                this.d.logger.warn('superagent: failed to deliver card notice %s to ticket %s: %s', noticeId, target.ticketId, String(error));
            }
        }
        return notified;
    }
    /** #1125 S2: parse the card IDs embedded in a host-authored `card-notice:*` input ID. */
    static cardNoticeMeta(noticeId) {
        if (!noticeId.startsWith('card-notice:'))
            return undefined;
        const parts = noticeId.split(':');
        const kind = parts[1];
        const first = parts[2] ?? '';
        if (first === '')
            return undefined;
        if (kind === 'superseded') {
            const replacement = parts[3] ?? '';
            return replacement !== ''
                ? { ackCardIds: [first, replacement], primaryCardId: replacement }
                : { ackCardIds: [first], primaryCardId: first };
        }
        return { ackCardIds: [first], primaryCardId: first };
    }
    /** #1125 S2: whether `session` has acknowledged a host-authored `card-notice:*` input (persisted on the note or in-memory fallback). */
    isCardNoticeAcked(input, session) {
        if (this.acknowledgedCardNotices.has(`${session}\0${input.id}`))
            return true;
        const ackedBy = input.ackedBy;
        if (ackedBy === null || typeof ackedBy !== 'object' || Array.isArray(ackedBy))
            return false;
        return Object.prototype.hasOwnProperty.call(ackedBy, session)
            && typeof ackedBy[session] === 'string';
    }
    /** #1125 S2: newest unacknowledged & still-readable decision card stop-hand notice on one ticket for `session`. */
    pendingCardNoticeInTicket(session, ticket) {
        if (ticket.ended !== undefined || !this.decisions.observerStorageReady)
            return undefined;
        for (let i = ticket.inputs.length - 1; i >= 0; i -= 1) {
            const input = ticket.inputs[i];
            if (input.kind !== 'note' || !input.id.startsWith('card-notice:'))
                continue;
            if (this.isCardNoticeAcked(input, session))
                continue;
            const meta = SuperagentHost.cardNoticeMeta(input.id);
            if (meta === undefined)
                continue;
            // #1125 S2 rework: if every card referenced by this stop-hand notice has been pruned from DecisionBook
            // (DECIDED_KEEP_MS / DECIDED_KEEP_MAX / upgrade with historical notices), the notice is no longer inspectable
            // and must be treated as expired rather than locking the member's session permanently.
            const readableCardId = this.decisions.get(meta.primaryCardId) !== undefined
                ? meta.primaryCardId
                : meta.ackCardIds.find(cid => this.decisions.get(cid) !== undefined);
            if (readableCardId === undefined)
                continue;
            return { ticketId: ticket.id, noticeId: input.id, cardId: readableCardId, notice: input.text };
        }
        return undefined;
    }
    /** #1125 S2: newest unacknowledged decision card stop-hand notice on one open ticket for `session`. */
    pendingCardNoticeForTicket(session, ticketId) {
        const ticket = this.store.tickets.get(ticketId);
        if (ticket === undefined)
            return undefined;
        return this.pendingCardNoticeInTicket(session, ticket);
    }
    /** #1125 S2: newest unacknowledged decision card stop-hand notice across open tickets currently held by `session` (zero-copy scan). */
    pendingCardNoticeOf(session) {
        let found;
        this.store.tickets.forEach(ticket => {
            if (found !== undefined || ticket.ended !== undefined)
                return;
            if (this.executor.memberOfTicket(ticket.id)?.member !== session)
                return;
            found = this.pendingCardNoticeInTicket(session, ticket);
        });
        return found;
    }
    /** #1125 S2: mark matching `card-notice:*` inputs acknowledged once `session` reads `cardId` via `a2a_ticket_read kind=card`, persisting on the ticket so restarts do not re-lock. */
    acknowledgeCardNoticesForRead(session, cardId) {
        const pendingToPersist = [];
        this.store.tickets.forEach(ticket => {
            if (ticket.ended !== undefined || this.executor.memberOfTicket(ticket.id)?.member !== session)
                return;
            const matched = [];
            for (const input of ticket.inputs) {
                if (input.kind !== 'note' || !input.id.startsWith('card-notice:'))
                    continue;
                const meta = SuperagentHost.cardNoticeMeta(input.id);
                if (meta === undefined || !meta.ackCardIds.includes(cardId))
                    continue;
                const alreadyPersisted = (() => {
                    const ackedBy = input.ackedBy;
                    return ackedBy !== null && typeof ackedBy === 'object' && !Array.isArray(ackedBy)
                        && Object.prototype.hasOwnProperty.call(ackedBy, session)
                        && typeof ackedBy[session] === 'string';
                })();
                this.recordAcknowledgedCardNotice(`${session}\0${input.id}`);
                if (!alreadyPersisted)
                    matched.push(input.id);
            }
            if (matched.length > 0)
                pendingToPersist.push({ ticketId: ticket.id, noticeIds: matched });
        });
        if (pendingToPersist.length === 0)
            return;
        const at = this.now();
        try {
            this.store.atomic(() => {
                for (const entry of pendingToPersist) {
                    const live = this.store.tickets.get(entry.ticketId);
                    if (live === undefined || live.ended !== undefined)
                        continue;
                    let dirty = false;
                    for (let i = 0; i < live.inputs.length; i += 1) {
                        const input = live.inputs[i];
                        if (!entry.noticeIds.includes(input.id))
                            continue;
                        const existing = input.ackedBy;
                        const base = existing !== null && typeof existing === 'object' && !Array.isArray(existing)
                            ? { ...existing }
                            : {};
                        if (typeof base[session] === 'string')
                            continue;
                        base[session] = at;
                        live.inputs[i] = { ...input, ackedBy: base };
                        dirty = true;
                    }
                    if (dirty)
                        this.store.tickets.save(live);
                }
            });
        }
        catch (error) {
            this.d.logger.warn('superagent: failed to persist card-notice acknowledgement for %s/%s: %s', session, cardId, String(error));
        }
    }
    /**
     * #1125: read-only decision card status lookup by card ID (`decided` option, `supersededBy`, `withdrawn`).
     * Router and observers may read any card in this team's book; regular members may read team (`router`/`observer`)
     * decision cards and `ticket`/`outbound` cards bound to their own tickets (never another seat's ticket/outbound card
     * or sensitive host-policy cards).
     */
    decisionCardStatus(session, rawCardId) {
        const isRouter = session === this.settings.router;
        const isMember = this.roleOf(session) === 'member' && this.settings.members.includes(session);
        if (!isRouter && !isMember)
            return { ok: false, code: 'not-member', error: 'only this team\'s members, observer, or router may read decision card status' };
        if (!this.decisions.observerStorageReady)
            return { ok: false, code: 'storage', error: 'decision book unavailable' };
        const cardId = typeof rawCardId === 'string' ? rawCardId.trim() : '';
        if (cardId === '')
            return { ok: false, code: 'card_id', error: 'card_id is required for kind card' };
        const card = this.decisions.get(cardId);
        if (card === undefined)
            return { ok: false, code: 'unknown-card', error: 'no decision card has that id' };
        const isObserver = this.isObserver(session);
        if (!isRouter && !isObserver) {
            const teamDecision = card.source === 'router' || card.source === 'observer';
            const ownedTicketId = card.source === 'ticket' ? card.ticketId : card.source === 'outbound' ? card.outbound?.ticketId : undefined;
            const ownsTicket = ownedTicketId !== undefined && (this.executor.memberOfTicket(ownedTicketId)?.member === session
                || card.by === session);
            const outboundApprover = card.source === 'outbound' && (this.settingsValue.approvers ?? []).includes(session);
            if (!teamDecision && !ownsTicket && !outboundApprover) {
                return { ok: false, code: 'not-yours', error: 'a member may read team decision cards and cards for its own tickets only' };
            }
        }
        // Follow supersede chain (cycle-guarded) to surface the terminal replacement ID when >1 hop.
        let latestCardId;
        if (card.supersededBy !== undefined) {
            const seen = new Set([card.id]);
            let nextId = card.supersededBy.cardId;
            while (nextId !== undefined && !seen.has(nextId)) {
                seen.add(nextId);
                latestCardId = nextId;
                nextId = this.decisions.get(nextId)?.supersededBy?.cardId;
            }
        }
        const state = card.supersededBy !== undefined ? 'superseded'
            : card.withdrawn !== undefined ? 'withdrawn'
                : card.decided !== undefined ? 'decided'
                    : 'open';
        let decidedProjection;
        if (card.decided !== undefined) {
            const hostAck = hostAcknowledged(card);
            const decidedBy = card.decided.by ?? (hostAck ? 'host' : 'owner');
            const firstLine = card.decided.text.split('\n')[0] ?? '';
            let optionIndex = typeof card.decided.option === 'number' && Number.isInteger(card.decided.option) && card.options[card.decided.option] !== undefined ? card.decided.option : undefined;
            if (optionIndex === undefined && firstLine.startsWith('决定：')) {
                const candidate = firstLine.slice('决定：'.length).trim();
                const idx = card.options.indexOf(candidate);
                if (idx >= 0)
                    optionIndex = idx;
            }
            const chosenOption = optionIndex !== undefined ? card.options[optionIndex] : undefined;
            const correction = card.observerDecision?.correction;
            decidedProjection = {
                at: card.decided.at,
                by: decidedBy,
                ...(card.decided.delegate !== undefined ? { delegate: card.decided.delegate } : {}),
                ...(optionIndex !== undefined ? { optionIndex } : {}),
                ...(chosenOption !== undefined ? { option: chosenOption } : {}),
                text: firstLine,
                ...(correction !== undefined ? {
                    correction: {
                        optionIndex: correction.option,
                        ...(card.options[correction.option] !== undefined ? { option: card.options[correction.option] } : {}),
                        at: correction.at,
                    },
                } : {}),
            };
        }
        this.acknowledgeCardNoticesForRead(session, card.id);
        return {
            ok: true,
            card: {
                id: card.id,
                source: card.source,
                level: card.level,
                question: card.question,
                options: card.options,
                at: card.at,
                state,
                ...(card.ticketId !== undefined ? { ticketId: card.ticketId } : {}),
                ...(card.relatedTicketId !== undefined ? { relatedTicketId: card.relatedTicketId } : {}),
                ...(card.supersedes !== undefined ? { supersedes: card.supersedes } : {}),
                ...(card.supersededBy !== undefined ? {
                    supersededBy: {
                        cardId: card.supersededBy.cardId,
                        at: card.supersededBy.at,
                        by: card.supersededBy.by,
                        ...(card.supersededBy.reason !== undefined ? { reason: card.supersededBy.reason } : {}),
                    },
                    ...(latestCardId !== undefined && latestCardId !== card.supersededBy.cardId ? { latestCardId } : {}),
                } : {}),
                ...(decidedProjection !== undefined ? { decided: decidedProjection } : {}),
                ...(card.withdrawn !== undefined ? {
                    withdrawn: {
                        at: card.withdrawn.at,
                        by: card.withdrawn.by,
                        ...(card.withdrawn.by === 'delegate' ? { delegate: card.withdrawn.delegate } : {}),
                        reason: card.withdrawn.reason,
                    },
                } : {}),
            },
        };
    }
    /**
     * #1049: write a ticket note through the engine and stamp its author in the same unit of work. Delivery to the member runs
     * in a microtask after this returns, so the member never reads the note unstamped. The author is the caller's role, set by
     * the host at the write site; nothing in the note's text can choose it.
     * @param author - owner, delegate (#1248), observer, router or host.
     * @throws what the engine throws: an unknown or ended ticket.
     */
    noteAs(ticketId, text, author) {
        return this.store.atomic(() => {
            const current = this.store.tickets.get(ticketId);
            // #929 gap 1b: an owner recovery note on a blocked/failed ticket with no open question must lift
            // `waitsForPerson` and reach the parked holder as a new delivery. Upstream `engine.note()` writes an
            // automatic `kind: 'note'` input that `Tickets.addInput` holds back while `waitsForPerson(ticket)` is true;
            // attaching a human workbench trigger delivers directly to the ticket (bypassing the router) and lifts the wait.
            if (author === 'owner' && current !== undefined && !current.ended && waitsForPerson(current)) {
                const trigger = this.workbenchTrigger(text);
                this.engine.receive(trigger);
                this.engine.attach(ticketId, trigger.id);
                const updated = this.store.tickets.get(ticketId);
                const reportAt = updated.assignments.at(-1)?.report?.at;
                if (reportAt !== undefined) {
                    const attached = updated.inputs.findLast(input => input.kind === 'trigger' && input.triggerId === trigger.id);
                    if (attached !== undefined && attached.at <= reportAt) {
                        const afterReport = new Date(Date.parse(reportAt) + 1).toISOString();
                        const inputs = updated.inputs.map(input => input.id === attached.id ? { ...attached, at: afterReport } : input);
                        this.store.tickets.save({ ...updated, inputs, updatedAt: updated.updatedAt > afterReport ? updated.updatedAt : afterReport });
                        return this.store.tickets.get(ticketId);
                    }
                }
                return updated;
            }
            // #1248: a delegate's note has the effect the owner delegated but is not a person's message. The engine lifts a wait only
            // for a person's message, so the host records that the delegate released it, keeping what the holder had reported.
            const parked = author === 'delegate' && current !== undefined && !current.ended && waitsForPerson(current) ? current.assignments.at(-1)?.report : undefined;
            if (parked !== undefined)
                this.engine.report(ticketId, { state: 'progress', summary: clip(`[宿主记录] 属主代理放行停等；此前报告 ${parked.state}：${parked.summary}`, 2_000) });
            const known = new Set((current?.inputs ?? []).map(input => input.id));
            const ticket = this.engine.note(ticketId, text);
            if (stampNewNote(ticket, known, text, author))
                this.store.tickets.save(ticket);
            return ticket;
        });
    }
    /**
     * R7b: the observer leaves a note on one of this team's open tickets. It reaches the member holding it as a fact that
     * grants nothing, like the router's notes; it cannot change, stop or reassign the ticket. A note carrying a question's
     * `[提问 <ticket>]` token handles that question, and starts the no-loop hour on the ticket.
     */
    observerNote(session, ticketId, text) {
        if (!this.isObserver(session))
            return { ok: false, code: 'not-observer', error: 'a2a_ticket_note serves only the team\'s observer' };
        const body = text.trim();
        if (body === '' || body.length > 4_000)
            return { ok: false, code: 'text', error: 'text must be 1..4000 characters' };
        const ticket = this.store.tickets.get(ticketId);
        if (ticket === undefined || ticket.ended !== undefined)
            return { ok: false, code: 'ticket', error: 'name an open ticket of this team' };
        try {
            this.noteAs(ticketId, `[观察者留言] ${body}`, 'observer');
        }
        catch (error) {
            return { ok: false, code: 'refused', error: error instanceof Error ? error.message : String(error) };
        }
        const at = Date.parse(this.now());
        this.questionGate.notedOn(ticketId, at);
        this.questionGate.acted(session, body, at);
        this.assistantEventsSettle(session, body);
        this.pass();
        return { ok: true, ticketId };
    }
    /** R7b: questions the observer did not settle go on to the person by the existing route. */
    questionTick() {
        let moved;
        try {
            moved = this.questionGate.tick(id => { const t = this.store.tickets.get(id); return t !== undefined && t.ended === undefined && t.attention !== undefined; }, Date.parse(this.now()));
        }
        catch (error) {
            this.d.logger.warn('superagent: question look skipped: %s', String(error));
            return;
        }
        const words = { unloaded: '观察者会话没有加载', silent: '观察者一小时内没有处理', 'still-waiting': '观察者处理后一小时单子仍在等' };
        for (const { ticketId, why } of moved) {
            const ticket = this.store.tickets.get(ticketId);
            if (ticket === undefined)
                continue;
            unattended(this.d.logger, `superagent: passing on the question of ticket ${ticketId}`, () => { this.relayReport(ticketId, 'waiting', `${words[why] ?? why}，问题按原路交给人。`); });
        }
        if (moved.length > 0)
            this.pass();
    }
    /**
     * Observer phase 1 (workbench-market 18 #883): what the observer reads of the same host's prompt-template plugin —
     * the card library, one session's own templates, and the intervention log (digests, never text). The plugin's
     * read-only routes are the source in phase 1. A host without the plugin, or with one older than 0.16 (schema 9),
     * answers `available: false` with why, never an error that stops the observer.
     */
    async promptTemplates(kind, q = {}) {
        // The plugin's /plugins/ routes answer this host's own loopback without a token; the observer never sees a credential.
        const read = this.d.templatesRead ?? (async (path) => {
            const home = this.d.homeUrl?.();
            if (home === undefined)
                throw new Error('web server not up');
            const res = await fetch(`${home}/plugins/dsh-prompt-templates/${path}`, { signal: AbortSignal.timeout(5_000) });
            return { status: res.status, body: await res.json().catch(() => undefined) };
        });
        // #762 review: one domain, one observer — templates and interventions are read for this team's own sessions only.
        // The library is the host's shared card set and is read whole.
        const team = new Set([this.settings.router, ...this.settings.members].filter((id) => typeof id === 'string'));
        const session = q.session_id?.trim() ?? '';
        if (kind !== 'library' && session !== '' && !team.has(session))
            return { ok: false, code: 'not-in-team', error: 'that session is not a member of this team: an observer reads its own team\'s sessions only' };
        const params = new URLSearchParams();
        let limit = INTERVENTIONS_READ_DEFAULT;
        if (kind === 'templates') {
            if (session === '')
                return { ok: false, code: 'session_id', error: 'kind templates needs session_id: the session whose own templates to read' };
            params.set('session_id', session);
        }
        if (kind === 'interventions') {
            if (q.since !== undefined && q.since.trim() !== '') {
                const at = Date.parse(q.since.trim());
                if (!/^\d{4}-\d{2}-\d{2}/.test(q.since.trim()) || Number.isNaN(at))
                    return { ok: false, code: 'since', error: 'since must be an ISO time, e.g. 2026-11-20T08:00:00Z' };
                params.set('since', new Date(at).toISOString());
            }
            if (q.source !== undefined && q.source.trim() !== '') {
                if (!['schedule', 'event', 'manual', 'plugin'].includes(q.source.trim()))
                    return { ok: false, code: 'source', error: 'source must be schedule, event, manual or plugin' };
                params.set('source', q.source.trim());
            }
            if (q.limit !== undefined && Number.isFinite(q.limit))
                limit = Math.max(1, Math.min(INTERVENTIONS_READ_MAX, Math.trunc(q.limit)));
            if (session !== '')
                params.set('session_id', session);
            // Without a session the plugin is asked for its widest page and the rows are kept to this team's sessions.
            params.set('limit', String(session !== '' ? limit : INTERVENTIONS_READ_MAX));
        }
        const target = `${kind === 'interventions' ? 'interventions' : 'library'}${params.size > 0 ? `?${params.toString()}` : ''}`;
        // Fixed words to the observer; the plugin's own error text goes to the host log only.
        const unavailable = (reason, detail) => {
            if (detail !== undefined)
                this.d.logger.warn('superagent: prompt-templates %s read: %s', kind, detail);
            return { ok: true, available: false, reason };
        };
        let out;
        try {
            out = await read(target);
        }
        catch (error) {
            return unavailable('dsh-prompt-templates could not be read on this host right now', error instanceof Error ? error.message : String(error));
        }
        if (out.status === 404)
            return unavailable('dsh-prompt-templates is not installed on this host, or is older than 0.16');
        const body = out.body;
        if (out.status !== 200 || body === undefined)
            return unavailable('dsh-prompt-templates did not answer the read', `HTTP ${String(out.status)}`);
        if (typeof body.schema !== 'number' || body.schema < 9 || !Array.isArray(body.items))
            return unavailable('dsh-prompt-templates is older than 0.16 (schema 9): upgrade it to read the library and the log');
        let items = body.items;
        if (kind === 'interventions' && session === '')
            items = items.filter(row => typeof row['session_id'] === 'string' && team.has(row['session_id'])).slice(-limit);
        return { ok: true, available: true, schema: body.schema, items };
    }
    /**
     * Observer phase 2 (T5-A): the observer casts one card into one of its own team's sessions, through the same host's
     * prompt-template plugin. The plugin only recognizes the caller as this a2a plugin, so who may cast is checked here:
     * the team's observer (by the session calling, never a parameter), into a session of this team other than itself, while
     * the owner has turned observerCast on. The target is woken so the card goes in at its next step.
     */
    castCard(observer, input, release) {
        const checked = this.castCheck(observer, input);
        if ('refusal' in checked)
            return checked.refusal;
        const { target, templateId, reason, basis, draft } = checked;
        // #902 S3: how the card goes in — insert (next step, woken), queue (its next turn, not woken), trigger (only while
        // idle: queued and woken now), or release (armed now, cast later when its condition holds).
        const mode = input.mode === undefined || input.mode === null || input.mode === '' ? 'insert' : String(input.mode);
        if (mode !== 'insert' && mode !== 'queue' && mode !== 'trigger' && mode !== 'release')
            return { ok: false, code: 'mode', error: 'mode is insert, queue, trigger or release' };
        // #902 review (#910 B1): an older plugin may ignore a mode it does not know, so only insert goes to one that does not declare queue.
        if (mode !== 'insert' && !this.castModes().includes('queue'))
            return { ok: true, available: false, reason: `this host's dsh-prompt-templates does not declare the queue mode (needs #89+): ${mode} is off here; cast insert` };
        if (mode === 'release')
            return this.armRelease(observer, { target, templateId, reason, basis }, input);
        if (mode !== 'insert' && mode !== 'queue' && mode !== 'trigger')
            return { ok: false, code: 'mode', error: 'mode is insert, queue, trigger or release' };
        if (mode === 'trigger' && target === this.settingsValue.router && this.settingsValue.observerTriggerRouter !== true)
            return { ok: false, code: 'trigger-router', error: 'trigger does not wake the router unless the owner allows it: cast insert or queue into it' };
        // #764 review: per target, at most CAST_PER_HOUR casts an hour and one wake per CAST_WAKE_MS; kept across restarts.
        const now = Date.parse(this.now());
        const limits = this.castLimits();
        const entry = limits[target] ?? { casts: [], wakeAt: 0 };
        entry.casts = entry.casts.filter(at => now - at < 3_600_000 && at <= now + 60_000);
        if (entry.casts.length >= CAST_PER_HOUR)
            return { ok: false, code: 'rate-limited', error: `at most ${String(CAST_PER_HOUR)} casts an hour into one session` };
        if (mode === 'trigger') {
            if (this.d.sessionBusy === undefined)
                return { ok: true, available: false, reason: 'this host cannot tell whether a session is idle, so it does not trigger' };
            if (this.d.sessionBusy(target) !== false)
                return { ok: false, code: 'busy', error: 'trigger only into an idle session: it is in a turn now (cast queue, or arm a release with when idle:<minutes>)' };
            const last = entry.triggerAt ?? 0;
            if (now - last < TRIGGER_MS && last <= now + 60_000)
                return { ok: false, code: 'trigger-limited', error: 'at most one trigger every 30 minutes into one session' };
        }
        // #902 review (#907 B2): every cast carries its team, observer and requested mode (and its release), when the plugin keeps it.
        const origin = this.castOrigin(observer, mode, release);
        const out = this.d.castCard?.({ sessionId: target, templateId, reason, basis, ...(draft !== undefined ? { authorSession: observer } : {}), ...(mode === 'insert' ? {} : { mode: 'queue' }), ...(origin !== undefined ? { origin } : {}) });
        if (out === undefined)
            return { ok: true, available: false, reason: 'dsh-prompt-templates with the cast service (0.17+) is not on this host' };
        if (!out.ok)
            return { ok: false, code: out.code ?? 'refused', error: out.error ?? 'the card was not cast' };
        entry.casts.push(now);
        // Wake the target so the card goes in at its next step (a wake carries no instruction of its own): insert at most
        // once per window; trigger always (its own limit above); queue never — it waits for the target's next turn.
        const wake = mode === 'trigger' || (mode === 'insert' && (now - entry.wakeAt >= CAST_WAKE_MS || entry.wakeAt > now + 60_000));
        if (wake) {
            entry.wakeAt = now;
            if (mode === 'trigger')
                entry.triggerAt = now;
        }
        // #902 review (#910 B2): the wake is reported as it went — sent, the target not live here, or failed — never assumed.
        // Only who casts now is told that it did not go and may cast again: what a release says is kept for a seat that sleeps.
        let wakeResult = 'none';
        if (wake) {
            try {
                wakeResult = this.d.deliverToSession(target, '[superagent card] 团队观察者投来一张卡，会在你下一步看到；它不是新的指令，不授予任何权限。', undefined, { again: release === undefined }) ? 'sent' : 'not-live';
            }
            catch {
                wakeResult = 'failed';
            }
        }
        limits[target] = entry;
        const recorded = this.saveCastLimits(limits);
        return { ok: true, mode, queued: out.queued ?? 1, woken: wakeResult === 'sent', wake: wakeResult, ...(recorded ? {} : { limitsRecorded: false }), ...(typeof out.id === 'string' ? { id: out.id } : {}), ...(origin !== undefined ? { origin } : {}), basis };
    }
    /** Before a cast runs: load its target when it sleeps. A queued card waits for the target's next turn; a release casts later, and that wakes a seat that sleeps. */
    async awakenForCast(observer, input) {
        if (input.mode === 'queue' || input.mode === 'release')
            return;
        const checked = this.castCheck(observer, input);
        if (!('refusal' in checked))
            await this.d.awaken?.(checked.target);
    }
    /** #902 review (#910 B1): the cast modes the plugin declares; an older plugin declares none, so only insert. */
    castModes() {
        try {
            return this.d.castCapabilities?.()?.modes ?? ['insert'];
        }
        catch {
            return ['insert'];
        }
    }
    /** The label a cast of this team carries in the plugin's queue and intervention log; undefined when the plugin keeps none. */
    castOrigin(observer, mode, release) {
        let keeps = false;
        try {
            keeps = this.d.castCapabilities?.()?.origin === true;
        }
        catch { /* none */ }
        if (!keeps)
            return undefined;
        return `${this.castTeamPrefix()}observer:${observer}|mode:${mode}${release !== undefined ? `|release:${release}` : ''}`;
    }
    /**
     * #911 review: withdraw this team's waiting casts and armed releases for the given sessions (the owner turned casting
     * off for them). Rows of other teams and rows from before origins are left alone; the owner withdraws those by hand.
     */
    withdrawCastsFor(sessions) {
        // #913 review: each withdrawal's answer is kept. A card already handed to a step (sent, not yet confirmed) or one the
        // plugin refuses is reported as not withdrawn: it is not claimed back here, and no new card goes to the member.
        const out = { withdrawn: 0, notWithdrawn: [], releasesWithdrawn: 0, releasesSaved: true };
        const svc = this.d.castQueue?.();
        for (const session of sessions) {
            let listed;
            try {
                listed = svc?.list({ sessionId: session, state: 'waiting', limit: 500 });
            }
            catch {
                listed = undefined;
            }
            if (svc !== undefined && listed?.ok !== true) {
                out.notWithdrawn.push(`${session}:list-failed`);
                continue;
            }
            for (const row of (Array.isArray(listed?.items) ? listed.items : [])) {
                if (typeof row.origin !== 'string' || !row.origin.startsWith(this.castTeamPrefix()))
                    continue;
                let answer;
                try {
                    answer = svc.withdraw({ sessionId: session, id: String(row.id), origin: row.origin });
                }
                catch {
                    answer = undefined;
                }
                if (answer?.ok === true && answer.withdrawn === true)
                    out.withdrawn += 1;
                else
                    out.notWithdrawn.push(String(row.id));
            }
        }
        const releases = this.releases();
        for (const r of releases)
            if (r.state === 'armed' && sessions.includes(r.session_id)) {
                r.state = 'withdrawn';
                r.endedAt = this.now();
                r.result = 'member-off';
                out.releasesWithdrawn += 1;
            }
        if (out.releasesWithdrawn > 0)
            out.releasesSaved = this.saveReleases(releases);
        if (out.notWithdrawn.length > 0 || !out.releasesSaved)
            this.d.logger.warn('superagent: casting off %s left %d cast(s) not withdrawn; releases saved: %s', sessions.join(','), out.notWithdrawn.length, String(out.releasesSaved));
        return out;
    }
    /** The prefix of every origin this team writes: the plugin, the team (its canvas), then the fields. */
    castTeamPrefix() { return `a2a|team:${this.settingsValue.canvas ?? 'primary'}|`; }
    /**
     * #902 S4: the team page's 待投卡 group: the switches, the members the owner turned casting off for, the casts still
     * waiting and the armed releases (no card text). Never throws: a fault reads as unavailable.
     */
    castsView() {
        const s = this.settingsValue;
        const base = { on: s.observerCast === true, draft: s.observerCardDraft === true, triggerRouter: s.observerTriggerRouter === true, off: [...(s.castOff ?? [])] };
        try {
            const out = this.ownerCastQueue({ state: 'waiting' });
            if (out.ok !== true || out.available === false)
                return { ...base, available: false };
            return { ...base, available: true, waiting: out.items, releases: out.releases.filter(r => r.state === 'armed' || r.state === 'releasing') };
        }
        catch {
            return { ...base, available: false };
        }
    }
    /** Who may cast what into whom (shared by casting now and arming a release). */
    castCheck(observer, input) {
        const no = (code, error) => ({ refusal: { ok: false, code, error } });
        if (!this.isObserver(observer))
            return no('not-observer', 'a2a_card_cast serves only the team\'s observer');
        if (this.settingsValue.observerCast !== true)
            return no('off', 'casting cards is off for this team (the owner turns on observerCast)');
        const target = String(input.session_id ?? '').trim();
        const team = new Set([this.settings.router, ...this.settings.members].filter((id) => typeof id === 'string'));
        if (target === '' || !team.has(target) || target === observer)
            return no('not-in-team', 'cast only into another session of this team');
        // #902 S4: the owner turned casting off for this member.
        if (!this.memberAccepting(target))
            return no('member-off', 'the owner turned acceptance off for that member');
        if (this.settingsValue.castOff?.includes(target) === true)
            return no('member-off', 'the owner turned casting off for that member');
        const templateId = String(input.template_id ?? '').trim();
        const reason = String(input.reason ?? '');
        if (templateId === '')
            return no('template', 'name the card (template_id from a2a_ticket_read kind library or templates)');
        // #902 S1: every cast names what it rests on — a ticket of this team, an event, or none with a sentence.
        const basis = this.castBasis(input.basis);
        if (typeof basis !== 'string')
            return { refusal: basis };
        // #902 S2: the observer's own card goes only to the members it was written for.
        const draft = this.observerCards()[templateId];
        // #908 review: an observer's own card is cast by the observer that wrote it (after a handover the new one writes its own).
        if (draft !== undefined && draft.author !== undefined && draft.author !== observer)
            return no('not-yours', 'that card was written by another observer session; write your own with a2a_card_draft');
        if (draft?.pending === true)
            return no('pending', 'an edit of that card did not finish; save it again with a2a_card_draft before casting it');
        if (draft !== undefined && draft.for !== 'team' && !draft.for.includes(target))
            return no('not-for', 'that card of yours is written for other members; edit its for list with a2a_card_draft');
        return { target, templateId, reason, basis, draft };
    }
    /**
     * #902 S3: arm a release — the cast waits here (not in the plugin) until its condition holds, then goes in the `then`
     * way through castCard, with every check and limit of a cast made at that moment. Conditions: `ticket:<id> <stage>`
     * (the ticket reaches person, person:<action>, working, idle or ended), `idle:<minutes>` (the target stays idle that
     * long, 10..1440), `at:<ISO time>` (5 minutes to 7 days ahead). It expires after expires_hours (default 24, at most 168).
     */
    armRelease(observer, cast, input) {
        const no = (code, error) => ({ ok: false, code, error });
        const now = Date.parse(this.now());
        const then = input.then === undefined || input.then === null || input.then === '' ? 'insert' : String(input.then);
        if (then !== 'insert' && then !== 'queue' && then !== 'trigger')
            return no('then', 'then is insert, queue or trigger: how the card goes in once released');
        if (then === 'trigger' && cast.target === this.settingsValue.router && this.settingsValue.observerTriggerRouter !== true)
            return no('trigger-router', 'trigger does not wake the router unless the owner allows it');
        const hours = input.expires_hours === undefined || input.expires_hours === null || input.expires_hours === '' ? RELEASE_HOURS : Number(input.expires_hours);
        if (!Number.isFinite(hours) || hours <= 0 || hours > RELEASE_HOURS_MAX)
            return no('expires', `expires_hours is 1..${String(RELEASE_HOURS_MAX)} (default ${String(RELEASE_HOURS)})`);
        const expiresAt = now + hours * 3_600_000;
        const when = this.releaseWhen(input.when, now, expiresAt);
        if (typeof when !== 'string')
            return when;
        if (then === 'trigger' && when.startsWith('idle:') === false && this.d.sessionBusy === undefined)
            return no('then', 'this host cannot tell whether a session is idle, so it does not trigger');
        const releases = this.releases();
        if (releases.filter(r => (r.state === 'armed' || r.state === 'releasing') && r.session_id === cast.target).length >= RELEASES_MAX)
            return no('full', `at most ${String(RELEASES_MAX)} armed releases per session: withdraw one with a2a_card_queue`);
        const release = { id: `r-${randomUUID().replace(/-/g, '').slice(0, 12)}`, observer, session_id: cast.target, template_id: cast.templateId, reason: cast.reason, basis: cast.basis, when, then: then, armedAt: new Date(now).toISOString(), expiresAt: new Date(expiresAt).toISOString(), state: 'armed' };
        releases.push(release);
        // #910 review B2: armed only once it is on disk; otherwise nothing is armed and the caller hears so.
        if (!this.saveReleases(releases))
            return no('not-saved', 'the release could not be written to disk, so nothing was armed');
        return { ok: true, mode: 'release', release: release.id, when, then, expiresAt: release.expiresAt, basis: cast.basis };
    }
    /** #902 S3: a release condition, normalized; or the refusal. */
    releaseWhen(raw, now, expiresAt) {
        const text = String(raw ?? '').replace(/\s+/g, ' ').trim();
        const no = (error) => ({ ok: false, code: 'when', error });
        if (/^event[:\s]/.test(text))
            return no('event conditions are not available yet (#902 S3 defers them): use ticket:, idle: or at:');
        const help = 'when is ticket:<id> <person|person:<action>|working|idle|ended>, idle:<minutes 10..1440>, or at:<ISO time 5 minutes..7 days ahead>';
        let m = /^ticket:(\S+) (person(?::(?:delivery|answer|review|blocked|failed))?|working|idle|ended)$/.exec(text);
        if (m !== null) {
            const key = m[1];
            const hits = key.length >= 8 ? this.store.tickets.list().filter(t => t.id === key || t.id.startsWith(key)) : [];
            if (hits.length !== 1)
                return no('ticket: must name one ticket of this team (its id, or a prefix of at least 8 characters)');
            return `ticket:${hits[0].id} ${m[2]}`;
        }
        m = /^idle:(\d+)$/.exec(text);
        if (m !== null) {
            const minutes = Number(m[1]);
            if (minutes < 10 || minutes > 1440)
                return no('idle: is 10..1440 minutes');
            return `idle:${String(minutes)}`;
        }
        m = /^at:(.+)$/.exec(text);
        if (m !== null) {
            const at = Date.parse(m[1]);
            if (!Number.isFinite(at) || at - now < AT_MIN_MS || at - now > AT_MAX_MS)
                return no('at: is an ISO time 5 minutes to 7 days ahead');
            if (at >= expiresAt)
                return no('at: falls after the release expires: raise expires_hours');
            return `at:${new Date(at).toISOString()}`;
        }
        return no(help);
    }
    /**
     * #902 S3: the release look, once a minute. An armed release whose condition holds goes in once, through castCard (so
     * the switch, the team, the card and the limits are checked again now); one past its time expires. A release whose
     * cast is refused ends failed, with the refusal kept, and is not tried again.
     */
    releaseTick() {
        const releases = this.releases();
        if (!releases.some(r => r.state === 'armed' || r.state === 'releasing'))
            return;
        const now = Date.parse(this.now());
        const at = new Date(now).toISOString();
        let changed = false;
        // #910 review B2: a release left `releasing` (the host stopped between writing it and hearing the plugin) is settled
        // from the plugin's queue: its row there (origin names the release) means it went; none means it did not, and it is
        // looked at again. A plugin that keeps no origin cannot tell, so it ends failed as uncertain rather than cast twice.
        for (const r of releases) {
            if (r.state !== 'releasing')
                continue;
            const found = this.releaseRow(r);
            if (found === 'unknown') {
                r.state = 'failed';
                r.endedAt = at;
                r.result = 'uncertain: the host stopped while releasing and the plugin keeps no origin to check';
                changed = true;
            }
            else if (found !== undefined) {
                r.state = 'released';
                r.endedAt = at;
                r.result = `reconciled ${found}`;
                changed = true;
            }
            else {
                r.state = 'armed';
                delete r.attemptAt;
                changed = true;
            }
        }
        for (const r of releases) {
            if (r.state !== 'armed')
                continue;
            if (now >= Date.parse(r.expiresAt)) {
                r.state = 'expired';
                r.endedAt = at;
                changed = true;
                continue;
            }
            let ready = false;
            if (r.when.startsWith('at:'))
                ready = now >= Date.parse(r.when.slice(3));
            else if (r.when.startsWith('idle:')) {
                const busy = this.d.sessionBusy?.(r.session_id);
                if (busy !== false) {
                    if (r.quietSince !== undefined) {
                        delete r.quietSince;
                        changed = true;
                    }
                }
                else if (r.quietSince === undefined) {
                    r.quietSince = at;
                    changed = true;
                }
                else
                    ready = now - Date.parse(r.quietSince) >= Number(r.when.slice(5)) * 60_000;
            }
            else {
                const [ticketPart, want] = r.when.split(' ');
                const ticket = this.store.tickets.get(ticketPart.slice(7));
                if (ticket !== undefined) {
                    const s = ticket.ended ? { stage: 'ended' } : ticketStage(ticket);
                    ready = want === s.stage || want === `${s.stage}:${'action' in s ? String(s.action) : ''}`;
                }
            }
            if (!ready)
                continue;
            // Written as releasing first: if that cannot be saved, nothing is cast this time.
            r.state = 'releasing';
            r.attemptAt = at;
            if (!this.saveReleases(releases)) {
                r.state = 'armed';
                delete r.attemptAt;
                continue;
            }
            // A trigger released by an idle condition finds the session idle; one released otherwise may find it busy, and then
            // the card is queued for its next turn instead of being refused.
            // A plugin that throws here leaves the release `releasing` (already on disk): the next look settles it by its origin,
            // and the other releases of this look go on (#913 review 2).
            let out;
            try {
                out = this.castCard(r.observer, { session_id: r.session_id, template_id: r.template_id, reason: r.reason, basis: r.basis, mode: r.then }, r.id);
                if (r.then === 'trigger' && out.ok === false && (out.code === 'busy' || out.code === 'trigger-limited'))
                    out = this.castCard(r.observer, { session_id: r.session_id, template_id: r.template_id, reason: r.reason, basis: r.basis, mode: 'queue' }, r.id);
            }
            catch (error) {
                this.d.logger.warn('superagent: release %s left releasing, settled at the next look: %s', r.id, String(error));
                continue;
            }
            r.state = out.ok === true && out.available !== false ? 'released' : 'failed';
            r.endedAt = at;
            r.result = out.ok === true ? (out.available === false ? String(out.reason ?? 'unavailable') : `${String(out.mode)}${typeof out.id === 'string' ? ` ${out.id}` : ''}`) : `${String(out.code)}: ${String(out.error ?? '')}`.slice(0, 300);
            changed = true;
        }
        if (changed)
            this.saveReleases(releases);
    }
    /** The plugin queue row a release produced (its id), none (undefined), or 'unknown' when the plugin keeps no origin. */
    releaseRow(r) {
        let keeps = false;
        try {
            keeps = this.d.castCapabilities?.()?.origin === true;
        }
        catch { /* none */ }
        // #913 review 2: a plugin that throws (its service or its database) is unknown too, and the other releases go on.
        let svc;
        try {
            svc = this.d.castQueue?.();
        }
        catch {
            return 'unknown';
        }
        if (!keeps || svc === undefined)
            return 'unknown';
        try {
            return this.releaseRowExact(r, svc);
        }
        catch {
            return 'unknown';
        }
    }
    releaseRowExact(r, svc) {
        // #913 review: ask for the exact origins this release could have cast with (its then mode, or queue when a trigger
        // found the target busy), so "none" is proven by the plugin's own filter, not by a window of recent rows.
        for (const mode of [...new Set([r.then, 'queue'])]) {
            const out = svc.list({ sessionId: r.session_id, origin: this.castOrigin(r.observer, mode, r.id), limit: 500 });
            if (out.ok !== true || !Array.isArray(out.items))
                return 'unknown';
            const row = out.items[0];
            if (row !== undefined)
                return String(row.id);
        }
        return undefined;
    }
    /** #902 S3: the team's releases (armed and the latest ended), in observer-releases.json. */
    releasesPath() { return join(this.stateDir, 'observer-releases.json'); }
    releases() {
        try {
            const v = JSON.parse(readFileSync(this.releasesPath(), 'utf8'));
            return Array.isArray(v.releases) ? v.releases : [];
        }
        catch {
            return [];
        }
    }
    /** @returns whether the releases reached the disk. */
    saveReleases(releases) {
        // Armed and releasing ones are all kept; of the ended, the newest 50.
        const open = (r) => r.state === 'armed' || r.state === 'releasing';
        const ended = releases.filter(r => !open(r)).slice(-50);
        const kept = releases.filter(r => open(r) || ended.includes(r));
        try {
            const path = this.releasesPath(), temporary = `${path}.tmp-${String(process.pid)}`;
            mkdirSync(this.stateDir, { recursive: true });
            writeFileSync(temporary, `${JSON.stringify({ releases: kept }, null, 2)}\n`, { mode: 0o600 });
            renameSync(temporary, path);
            return true;
        }
        catch (error) {
            this.d.logger.warn('superagent: releases not saved: %s', String(error));
            return false;
        }
    }
    /**
     * #902 S1: a cast's basis — `ticket:<id>` (a ticket of this team, named by its id or an unambiguous prefix of at least 8
     * characters), `event:<id>`, or `none: <one sentence>`; one line, at most 200 characters. Returns the normalized basis,
     * or the refusal.
     */
    castBasis(raw) {
        const text = String(raw ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
        const refuse = (error) => ({ ok: false, code: 'basis', error });
        if (text === '' || text.length > 200)
            return refuse('give a basis: ticket:<id> of this team, event:<id>, or none: <why>; one line, at most 200 characters');
        const m = /^(ticket|event|none):\s*(.+)$/.exec(text);
        if (m === null)
            return refuse('basis must start with ticket:, event: or none:');
        if (m[1] === 'none')
            return `none: ${m[2].trim()}`;
        // #907 review B1: an event basis names an event this team recorded (a trigger in its own store: a request, an
        // A2A or GitHub message it took in). Anything else has no record here to check, so it is refused and the observer
        // says what it saw with none: <sentence> instead.
        if (m[1] === 'event') {
            const id = m[2].trim();
            if (this.store.triggers.get(id) === undefined)
                return refuse('event: must name an event this team recorded (a trigger id from its state); for anything else write none: <what you saw>');
            return `event:${id}`;
        }
        const key = m[2].trim();
        const hits = key.length >= 8 ? this.store.tickets.list().filter(t => t.id === key || t.id.startsWith(key)) : [];
        if (hits.length !== 1)
            return refuse('ticket: must name one ticket of this team (its id, or a prefix of at least 8 characters)');
        return `ticket:${hits[0].id}`;
    }
    /** #902 S2: the observer's own cards of this team, by template id: who each is for, its scene and what it came from. */
    observerCardsPath() { return join(this.stateDir, 'observer-cards.json'); }
    observerCards() {
        try {
            const v = JSON.parse(readFileSync(this.observerCardsPath(), 'utf8'));
            return v.cards ?? {};
        }
        catch {
            return {};
        }
    }
    /** @returns whether the cards reached the disk (#908 review: a failed write is reported, never taken as saved). */
    saveObserverCards(cards) {
        try {
            const path = this.observerCardsPath(), temporary = `${path}.tmp-${String(process.pid)}`;
            mkdirSync(this.stateDir, { recursive: true });
            writeFileSync(temporary, `${JSON.stringify({ cards }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
            renameSync(temporary, path);
            return true;
        }
        catch (error) {
            this.d.logger.warn('superagent: observer cards not saved: %s', String(error));
            return false;
        }
    }
    /**
     * #902 S2: the observer writes its own cards — ordinary session templates of its own session, through the same host's
     * prompt-template plugin (#87+) — each for named members of this team (or the whole team), with a one-line scene and,
     * optionally, the library card it came from. Off unless the owner turns on observerCardDraft; at most
     * OBSERVER_CARDS_MAX per team. Actions: list (default), create, update (id), delete (id).
     */
    cardDraft(observer, input) {
        if (!this.isObserver(observer))
            return { ok: false, code: 'not-observer', error: 'a2a_card_draft serves only the team\'s observer' };
        const cards = this.observerCards();
        const action = String(input.action ?? 'list');
        if (action === 'list')
            return { ok: true, on: this.settingsValue.observerCardDraft === true, cards: Object.entries(cards).map(([id, { author, ...c }]) => ({ id, ...c, mine: author === undefined || author === observer })) };
        if (this.settingsValue.observerCardDraft !== true)
            return { ok: false, code: 'off', error: 'writing your own cards is off for this team (the owner turns on observerCardDraft)' };
        const svc = this.d.cardDrafts?.();
        if (svc === undefined)
            return { ok: true, available: false, reason: 'dsh-prompt-templates with author-session cards (#87) is not on this host' };
        const id = String(input.id ?? '').trim();
        // #908 review B1: a card is changed only by the observer that wrote it (a card from before authors were kept counts as
        // the current observer's, and the plugin still checks the template belongs to the calling session).
        if ((action === 'delete' || action === 'update') && cards[id] !== undefined && cards[id].author !== undefined && cards[id].author !== observer)
            return { ok: false, code: 'not-yours', error: 'that card was written by another observer session' };
        if (action === 'delete') {
            if (cards[id] === undefined)
                return { ok: false, code: 'card', error: 'no card of yours with that id' };
            const out = svc.remove({ authorSession: observer, id });
            if (!out.ok)
                return out;
            // The host's record goes only when the template is gone: deleted now, or already gone from the session.
            if (out.deleted !== true && svc.has(observer, id))
                return { ok: false, code: 'not-deleted', error: 'the plugin kept that card (it is not your session\'s template); nothing was removed' };
            const before = cards[id];
            delete cards[id];
            if (!this.saveObserverCards(cards)) {
                cards[id] = before;
                return { ok: false, code: 'not-saved', error: 'the card was deleted but the team record could not be written; it will show until the next save' };
            }
            return { ok: true, deleted: out.deleted === true, ...(out.deleted !== true ? { reconciled: true } : {}) };
        }
        if (action !== 'create' && action !== 'update')
            return { ok: false, code: 'input', error: 'action is list, create, update or delete' };
        if (action === 'update' && cards[id] === undefined)
            return { ok: false, code: 'card', error: 'no card of yours with that id' };
        if (action === 'create' && Object.keys(cards).length >= OBSERVER_CARDS_MAX)
            return { ok: false, code: 'full', error: `at most ${String(OBSERVER_CARDS_MAX)} cards of your own per team: delete one first` };
        const team = new Set([this.settings.router, ...this.settings.members].filter((s) => typeof s === 'string' && s !== observer));
        const forRaw = input.for;
        const named = Array.isArray(forRaw) ? [...new Set(forRaw.map(v => String(v).trim()))] : forRaw === 'team' ? ['team'] : [];
        const forList = named.length === 1 && named[0] === 'team' ? 'team' : named;
        if (forList !== 'team' && (forList.length === 0 || forList.some(s => !team.has(s))))
            return { ok: false, code: 'for', error: 'for is ["team"] or a list of this team\'s sessions (not you)' };
        const scene = String(input.scene ?? '').replace(/\s+/g, ' ').trim();
        if (scene === '' || scene.length > 200)
            return { ok: false, code: 'scene', error: 'scene is one line of 1..200 characters: the business situation this card is for' };
        const from = input.from === undefined || input.from === null || String(input.from).trim() === '' ? undefined : String(input.from).trim().slice(0, 100);
        const description = `for: ${forList === 'team' ? 'team' : forList.join(', ')} · scene: ${scene}${from !== undefined ? ` · from: ${from}` : ''}`.slice(0, 512);
        // #913 review: an edit is marked pending on disk before the plugin's text changes, so a stop or a failed write between
        // the two never leaves new text under the old audience: a pending card is not cast until a save completes it.
        const before = action === 'update' ? cards[id] : undefined;
        if (before !== undefined) {
            cards[id] = { ...before, pending: true };
            if (!this.saveObserverCards(cards))
                return { ok: false, code: 'not-saved', error: 'the team record could not be written, so nothing was changed' };
        }
        const out = svc.draft({ authorSession: observer, ...(action === 'update' ? { id } : {}), name: String(input.name ?? ''), content: String(input.content ?? ''), description });
        if (!out.ok || typeof out.id !== 'string') {
            if (before !== undefined) {
                cards[id] = before;
                if (!this.saveObserverCards(cards))
                    return { ...out, pending: true };
            }
            return out;
        }
        cards[out.id] = { name: String(out.name ?? input.name ?? ''), for: forList, scene, ...(from !== undefined ? { from } : {}), at: this.now(), sha256: String(out.content_sha256 ?? ''), author: observer };
        if (!this.saveObserverCards(cards)) {
            if (out.created !== true)
                return { ok: false, code: 'not-saved', pending: true, error: 'the card text changed but the team record could not be finished; the card stays pending (not cast) until you save it again' };
            // A new card the team record cannot hold is taken back, and whether that worked is said.
            let removed;
            try {
                removed = svc.remove({ authorSession: observer, id: out.id });
            }
            catch {
                removed = undefined;
            }
            if (removed?.ok === true && removed.deleted === true)
                return { ok: false, code: 'not-saved', error: 'the team record could not be written, so the new card was taken back' };
            return { ok: false, code: 'not-saved', orphan: out.id, error: `the team record could not be written and the new card ${out.id} could not be taken back: delete it from your session's templates` };
        }
        return { ok: true, id: out.id, created: out.created === true, for: forList, scene, sha256: String(out.content_sha256 ?? '') };
    }
    /**
     * #902 S1: the observer reads or withdraws cards queued for its own team's sessions, through the same host's
     * prompt-template plugin (0.23.1+). Another team's or session's rows are never shown or touched.
     */
    cardQueue(observer, input) {
        if (!this.isObserver(observer))
            return { ok: false, code: 'not-observer', error: 'a2a_card_queue serves only the team\'s observer' };
        try {
            return this.castQueueView(input, observer);
        }
        catch (error) {
            return { ok: false, code: 'plugin', error: `the prompt-template plugin failed: ${String(error?.message ?? error)}` };
        }
    }
    /**
     * #902 S4: the same list and withdraw for the owner's team page (the face checks the owner's browser proof): what waits
     * in the plugin's queue for this team's sessions, and this team's releases.
     */
    ownerCastQueue(input) {
        try {
            return this.castQueueView(input, undefined);
        }
        catch (error) {
            return { ok: false, code: 'plugin', error: `the prompt-template plugin failed: ${String(error?.message ?? error)}` };
        }
    }
    /**
     * #907 review B2: rows are attributed by the origin each cast carried (this team's prefix, the observer, the requested
     * mode, the release), not by who the target is now. A row of another team is never shown or touched, even for a
     * session both teams share. A row cast before origins (`legacy: true`) is shown for this team's sessions, and only the
     * owner withdraws it. The observer withdraws only what it cast itself; the owner, anything of this team. No row shows
     * the observer's session id: the observer sees `mine`.
     */
    castQueueView(input, observer) {
        const team = new Set([this.settings.router, ...this.settings.members].filter((id) => typeof id === 'string'));
        const session = String(input.session_id ?? '').trim();
        // #911 review B2: a row is this team's by its origin, so a cast for a member that has since moved to another team is
        // still listed and withdrawn here; only a list or withdraw for a session never on this team, with no row of ours, is refused.
        if (session !== '' && !team.has(session) && input.action !== 'withdraw')
            return { ok: false, code: 'not-in-team', error: 'that session is not on this team' };
        const svc = this.d.castQueue?.();
        if (svc === undefined)
            return { ok: true, available: false, reason: 'dsh-prompt-templates with the durable cast queue (#902 S1) is not on this host' };
        const prefix = this.castTeamPrefix();
        const field = (origin, name) => origin.split('|').find(part => part.startsWith(`${name}:`))?.slice(name.length + 1);
        // #913 review: a row without an origin has no evidence of which team cast it, so no team view lists or withdraws it.
        // Such rows were cast before origins and end within the plugin's wait limit (an hour) on their own.
        const ours = (row) => typeof row.origin === 'string' && row.origin.startsWith(prefix) ? 'team' : undefined;
        // #911 review: only these fields of a plugin row leave this host's state and tools, whatever the plugin adds later.
        const FIELDS = ['id', 'session_id', 'template_id', 'name', 'version', 'caller', 'reason', 'basis', 'at', 'state', 'ended_at', 'mode', 'sent_at'];
        const view = (row) => {
            const origin = row.origin;
            const rest = {};
            for (const key of FIELDS)
                if (key in row)
                    rest[key] = row[key];
            if (typeof origin !== 'string')
                return { ...rest, legacy: true };
            const release = field(origin, 'release');
            return { ...rest, requested: field(origin, 'mode') ?? null, ...(release !== undefined ? { release } : {}), ...(observer !== undefined ? { mine: field(origin, 'observer') === observer } : {}) };
        };
        if (input.action === 'withdraw') {
            const id = String(input.id ?? '').trim();
            // #902 S3: an armed release is withdrawn here, before it ever reaches the plugin.
            if (id.startsWith('r-')) {
                const releases = this.releases();
                // Releases live in this team's own state directory: each is this team's, wherever its target sits now.
                const r = releases.find(x => x.id === id);
                if (r === undefined)
                    return { ok: false, code: 'release', error: 'no release of this team with that id' };
                if (observer !== undefined && r.observer !== observer)
                    return { ok: false, code: 'not-yours', error: 'that release was armed by another observer session; the owner can withdraw it' };
                if (r.state !== 'armed')
                    return { ok: true, withdrawn: false, state: r.state };
                r.state = 'withdrawn';
                r.endedAt = this.now();
                if (!this.saveReleases(releases))
                    return { ok: false, code: 'not-saved', error: 'the withdrawal could not be written to disk; the release stays armed' };
                return { ok: true, withdrawn: true };
            }
            if (session === '' || id === '')
                return { ok: false, code: 'input', error: 'withdraw takes session_id and id' };
            if (!team.has(session) && observer !== undefined)
                return { ok: false, code: 'not-in-team', error: 'that session is not on this team; the owner can withdraw a card cast before it moved' };
            const listed = svc.list({ sessionId: session, limit: 500 });
            const row = listed.ok === true && Array.isArray(listed.items) ? listed.items.find(item => item.id === id) : undefined;
            const kind = row === undefined ? undefined : ours(row);
            if (row === undefined || kind === undefined)
                return { ok: false, code: 'cast', error: 'no cast of this team with that id for that session' };
            if (observer !== undefined && field(String(row.origin), 'observer') !== observer)
                return { ok: false, code: 'not-yours', error: 'that card was cast by another observer session; the owner can withdraw it' };
            return svc.withdraw({ sessionId: session, id, ...(typeof row.origin === 'string' ? { origin: row.origin } : {}) });
        }
        const state = input.state === undefined ? undefined : String(input.state);
        const out = svc.list({ ...(session !== '' ? { sessionId: session } : {}), ...(state !== undefined ? { state } : {}), limit: 100 });
        if (out.ok !== true || !Array.isArray(out.items))
            return out;
        const releases = this.releases().filter(r => session === '' || r.session_id === session).reverse().map(({ observer: by, ...r }) => ({ ...r, ...(observer !== undefined ? { mine: by === observer } : {}) }));
        return { ok: true, items: out.items.filter(row => ours(row) !== undefined).map(view), releases };
    }
    /** #764 review: the per-target cast limits, kept in the team's observer-casts.json. */
    castLimitsPath() { return join(this.stateDir, 'observer-casts.json'); }
    castLimits() {
        try {
            const path = this.castLimitsPath();
            if (!existsSync(path))
                return {};
            const raw = JSON.parse(readFileSync(path, 'utf8'));
            const out = {};
            for (const [k, v] of Object.entries(raw ?? {}))
                out[k] = { casts: Array.isArray(v?.casts) ? v.casts.filter((n) => typeof n === 'number' && Number.isFinite(n)) : [], wakeAt: typeof v?.wakeAt === 'number' ? v.wakeAt : 0, ...(typeof v?.triggerAt === 'number' ? { triggerAt: v.triggerAt } : {}) };
            return out;
        }
        catch {
            return {};
        }
    }
    /** @returns whether the limits reached the disk. */
    saveCastLimits(limits) {
        try {
            const path = this.castLimitsPath(), temporary = `${path}.tmp-${String(process.pid)}`;
            mkdirSync(this.stateDir, { recursive: true });
            writeFileSync(temporary, JSON.stringify(limits), { mode: 0o600 });
            renameSync(temporary, path);
            return true;
        }
        catch (error) {
            this.d.logger.warn('superagent: cast limits not saved: %s', String(error));
            return false;
        }
    }
    /** R7b: what the observer holds now (for the team state). */
    observerQuestions() { return this.questionGate.holds(); }
    /**
     * A ready report from a member that has ygl-trees but names nothing it wrote there is sent back once (design Y2): the
     * second ready goes through, so a ticket with nothing worth keeping is never held.
     * @returns the refusal, or undefined to take the report.
     */
    yglReadyRefusal(member, ticketId, state, ids) {
        if (state !== 'ready' || ids.length > 0 || (this.d.hasTool?.(member, YGL_WRITE) !== true && this.d.hasTool?.(member, YGL_TREES) !== true) || this.yglReminded.has(ticketId))
            return undefined;
        this.recordYglReminded(ticketId);
        return { ok: false, code: 'ygl-record', error: 'Before ready, record what this ticket found in ygl-trees: evidence and claims with mcp__ygl__write (or mcp__ygl__trees), and kb add what the next session should reuse. Then report ready again with the ids in ygl. If nothing here is worth keeping, report ready again and say why in summary; this reminder comes only once.' };
    }
    /** The team page's 搜索 (host/search.ts): this team's records only (including decision cards & supersede lineage, #1125). */
    search(query) { return searchTeam(this.store, query, this.decisions); }
    /**
     * The logins with push access to the team's GitHub repositories, for the owner to add to allowed.github (design
     * github-issues G6). The caller saves them, so the write goes through settings like any other.
     * @returns the logins to add, or why not.
     */
    async githubCollaborators() {
        const repos = this.settingsValue.github?.repos ?? [];
        if (repos.length === 0)
            return { ok: false, code: 'no-repos', error: 'list the team\'s GitHub repositories first' };
        try {
            return { ok: true, logins: await this.issues.collaborators(repos) };
        }
        catch (error) {
            return { ok: false, code: 'github', error: String(error).slice(0, 300) };
        }
    }
    /** Tools the owner granted the team for this session's role (design tool-requests T1). */
    grantedTools(session) {
        const role = this.toolRoleOf(session);
        const cls = role === undefined ? undefined : grantClass(role);
        return cls === undefined ? [] : this.settingsValue.extraTools?.[cls] ?? [];
    }
    /**
     * A grantable tool was refused to a team session: ask the owner with a P0 card, once per role and tool (T3). A tool the
     * owner declined is not asked about again within a day.
     * @returns what the refusal should add, for the session to read.
     */
    /** Design outbound-requests O1, O2: a team session asks for a message to another team on a ticket; a P0 card decides it. */
    async requestOutbound(session, ask) {
        const check = () => {
            const ticket = typeof ask.ticket_id === 'string' ? this.store.tickets.get(ask.ticket_id.trim()) : undefined;
            const r = this.toolRoleOf(session);
            return this.outbound.check(session, ask, { role: r === 'assistant' ? undefined : r, a2aOn: this.settingsValue.sources.a2a, own: ownAddresses(this.d.handleOf, this.settingsValue.canvas, [this.settingsValue.router, ...this.pool(), ...this.settings.observers, ...this.assistants()]),
                ticket: ticket === undefined ? undefined : { open: !ticket.ended, title: ticket.title, holder: this.executor.list().find(b => b.ticketId === ticket.id)?.member } });
        };
        let checked = check();
        if (!checked.ok)
            return checked;
        const staged = this.stageCardFiles(session, ask.files);
        if (!staged.ok)
            return staged;
        if (CLI_HANDLE_RE.test(checked.address)) {
            if (!await this.a2a.admitsOutboundCli(checked.address))
                return { ok: false, code: 'address', error: 'the CLI handle must have a local canvas link and pass admission' };
            // Ownership or capacity may have changed while admission was checked.
            checked = check();
            if (!checked.ok)
                return checked;
        }
        const out = this.decisions.propose({ source: 'outbound', by: session, at: this.now(), question: `${this.displayName(session)} ${checked.question}${fileCardLines(staged.files)}`, ...(checked.reason !== undefined ? { reason: checked.reason } : {}), ...(staged.files.length > 0 ? { files: staged.files } : {}), spec: { level: 'P0', options: [OUTBOUND_APPROVE, OUTBOUND_DECLINE], recommended: OUTBOUND_APPROVE }, outbound: { ticketId: checked.ticketId, address: checked.address, text: checked.text, team: this.settingsValue.canvas ?? '', title: checked.title, ...(staged.files.length > 0 ? { files: staged.files } : {}) } });
        if (out.ok && out.reused !== true)
            this.outbound.waiting(out.id, checked.ticketId, checked.address, checked.text, session, staged.files);
        return out.ok ? { ok: true, card_id: out.id, ...(staged.files.length > 0 ? { files: staged.files.map(f => ({ name: f.name, size: f.size, sha256: f.sha256 })) } : {}) } : out;
    }
    /** Validate retained server-owned approval, not recovery-call text or a member's assertion. */
    outboundApproval(record) {
        const deny = (code, error) => ({ ok: false, code, error });
        if (!this.settingsValue.sources.a2a || this.settingsValue.paused)
            return deny('a2a-off', '团队来源已停用或暂停，未恢复发送。');
        const ticket = this.store.tickets.get(record.ticketId);
        if (ticket === undefined || ticket.ended !== undefined)
            return deny('ticket', '原工单不存在或已结束，未恢复发送。');
        const card = this.decisions.get(record.card), payload = card?.outbound;
        if (card?.source !== 'outbound' || card.decided === undefined || card.by !== record.by || payload === undefined
            || card.decided.text.split('\n')[0] !== '决定：' + OUTBOUND_APPROVE
            || !Number.isFinite(Date.parse(card.decided.at)) || Date.parse(this.now()) < Date.parse(card.decided.at)
            || Date.parse(this.now()) - Date.parse(card.decided.at) > 30 * 86_400_000
            || payload.ticketId !== record.ticketId || payload.address !== record.address || payload.text !== record.text
            || JSON.stringify(payload.files?.map(f => f.sha256) ?? []) !== JSON.stringify(record.files?.map(f => f.sha256) ?? [])
            || payload.team === '' || payload.team !== this.settingsValue.canvas)
            return deny('outbound-approval', '缺少相符且有效的原批准载荷，未恢复发送；旧记录需维护核账。');
        const title = payload.title.length > 80 ? payload.title.slice(0, 80) + '…' : payload.title;
        return { ok: true, at: card.decided.at, team: payload.team,
            message: withFileRefs('[来自 superagent 团队 ' + payload.team + ' 的请求 · 工单「' + title + '」]\n' + payload.text, payload.files) };
    }
    async prepareNarrowOutbound(card, task, receiver, reconciliation) { try {
        return { ok: true, proposal: await this.narrowOutbound.prepare(card, task, receiver, reconciliation) };
    }
    catch {
        return { ok: false, code: 'narrow-recovery-refused', error: '原批准、尝试链或精确接收身份无法可靠核验，未发送。' };
    } }
    async runNarrowOutbound(card, task, permit, send) { try {
        return { ...await this.narrowOutbound.run(card, task, permit, send) };
    }
    catch {
        return { ok: false, code: 'narrow-recovery-refused', error: '窄恢复许可或原请求状态不匹配，未发送。' };
    } }
    /** Only invoked by the browser-owner face; this does not expand any model role's tools. */
    async recoverOutbound(card, task, retry) {
        try {
            return { ...await this.outbound.recover(card, task, retry) };
        }
        catch {
            return { ok: false, code: 'outbound-storage', error: '外发状态未能可靠保存，未确认再次发送；请按原 task 对账。' };
        }
    }
    /** Design outbound-requests O3: an approver the owner named decides an outbound card it did not raise, with a reason. */
    approverDecide(session, id, option, reason) {
        const card = this.decisionCards().find(row => row.id === id);
        // #888 D3: an approver has no input fields and its reason is not an input; an option that needs input waits for the owner.
        if (card !== undefined && typeof option === 'string' && inputFor(card, option) !== undefined)
            return { ok: false, code: 'needs-input', error: 'that option needs the owner to fill something in; only the owner can choose it on the decision page' };
        const checked = approverCheck({ approvers: this.settingsValue.approvers ?? [], role: this.toolRoleOf(session), card, session, reason });
        // #1248: an approver's decision has the same effect and is recorded under the approver's name, not as the owner's.
        return checked.ok ? this.decide(id, 'choose', option, `审批人 ${this.displayName(session)}：${checked.reason}`, undefined, false, undefined, { name: this.displayName(session) }) : checked;
    }
    peerChannels;
    servedPeerGrants = new Map();
    peerTeam() {
        const canvas = this.settingsValue.canvas;
        return canvas === undefined ? undefined : this.d.peerTeamAddress?.(canvas);
    }
    resolvePeer(value) {
        return this.resolveSeat(value, [...this.settings.members, ...this.settings.remoteMembers.map(row => row.ref)]
            .filter(id => this.peerChannels.binding(id) !== undefined));
    }
    peerRemote(member) {
        return this.settings.remoteMembers.find(row => row.ref === member && row.platform !== PI_PLATFORM && row.url !== '');
    }
    syncPeerBindings() {
        const team = this.peerTeam(), served = this.settingsValue.serves;
        const members = new Map();
        const eligible = (id, remote) => presetRefusal(undefined, [id], this.d.presetOf ?? (() => undefined), remote) === undefined;
        if (team !== undefined) {
            for (const id of this.settings.members)
                if (id !== this.settingsValue.router && !this.isAssistant(id) && eligible(id, false))
                    members.set(id, team);
            for (const remote of this.settings.remoteMembers) {
                if (remote.platform !== PI_PLATFORM && remote.url !== '')
                    members.set(remote.ref, JSON.stringify([team, remote.key, remote.url]));
            }
        }
        if (served?.team !== undefined) {
            for (const id of served.members)
                if (eligible(id, true))
                    members.set('served:' + id, JSON.stringify([served.team, served.key, served.url]));
        }
        this.peerChannels.syncMembers(members);
    }
    peerAssignment(sender, ticketId) {
        const ticket = this.store.tickets.get(ticketId);
        if (!ticket || ticket.ended || this.store.loadError !== undefined)
            return undefined;
        const binding = this.executor.bindingFor(sender, ticketId);
        return ticket.assignments.find(row => row.id === binding?.assignmentId && row.state === 'running')?.id;
    }
    peerTargetCurrent(target) {
        return !this.settingsValue.paused && this.peerChannels.ready && this.peerTeam() === target.team && this.peerAssignment(target.sender, target.ticketId) === target.assignment &&
            this.peerChannels.binding(target.sender) === target.senderBinding && this.peerChannels.binding(target.recipient) === target.recipientBinding;
    }
    async proposePeerChannel(sender, ticketId, to, reason) {
        if (!reason.trim() || reason.length > 500)
            return { ok: false, code: 'reason' };
        if (this.settingsValue.paused)
            return { ok: false, code: 'paused' };
        const served = this.settingsValue.serves;
        if (served?.members.includes(sender))
            return this.forwardPeerChannel(sender, 'peer-channel-propose', { ticket_id: ticketId, to, reason });
        this.syncPeerBindings();
        const recipient = this.resolvePeer(to), team = this.peerTeam(), assignment = this.peerAssignment(sender, ticketId);
        const senderBinding = this.peerChannels.binding(sender);
        const recipientBinding = recipient === undefined ? undefined : this.peerChannels.binding(recipient);
        if (!recipient || recipient === sender || !team || !assignment || !senderBinding || !recipientBinding)
            return { ok: false, code: 'not-granted' };
        const remote = this.peerRemote(recipient), remoteSender = this.peerRemote(sender);
        let senderReceivingBinding;
        if (remoteSender !== undefined) {
            if (await this.d.peerHostMatches?.(remoteSender.url, remoteSender.key) !== true)
                return { ok: false, code: 'unavailable' };
            const answer = await this.postPeerMember(remoteSender, 'peer-channel-binding', team);
            if (answer.ok !== true || typeof answer.binding !== 'string')
                return { ok: false, code: 'unavailable' };
            senderReceivingBinding = answer.binding;
        }
        let receivingBinding;
        if (remote !== undefined) {
            if (await this.d.peerHostMatches?.(remote.url, remote.key) !== true)
                return { ok: false, code: 'unavailable' };
            const answer = await this.postPeerMember(remote, 'peer-channel-binding', team);
            if (answer.ok !== true || typeof answer.binding !== 'string')
                return { ok: false, code: 'unavailable' };
            receivingBinding = answer.binding;
        }
        const target = { kind: 'peer-channel', team, ticketId, assignment, sender, senderBinding, recipient, recipientBinding,
            ...(receivingBinding !== undefined ? { receivingBinding } : {}), ...(senderReceivingBinding !== undefined ? { senderReceivingBinding } : {}) };
        this.syncPeerBindings();
        if (!this.decisions.observerStorageReady || !this.peerTargetCurrent(target))
            return { ok: false, code: 'not-granted' };
        try {
            return this.decisions.propose({ source: 'peer-channel', by: sender, at: this.now(), question: this.displayName(sender) + ' 申请与 ' +
                    this.displayName(recipient) + ' 就工单 ' + ticketId + ' 交流七天。', reason: reason.trim(),
                spec: { level: 'P1', options: [PEER_CHANNEL_APPROVE, PEER_CHANNEL_DECLINE], recommended: PEER_CHANNEL_APPROVE }, observerTarget: target });
        }
        catch {
            return { ok: false, code: 'storage' };
        }
    }
    async postPeerMember(remote, op, team, message) {
        try {
            return await this.d.signedPost?.(remote.url, '/a2a/superagent-member', { op, member: remote.ref.replace(/@[0-9a-f]{8}$/, ''), team, ...(message !== undefined ? { message } : {}) }) ?? { ok: false, code: 'unavailable' };
        }
        catch {
            return { ok: false, code: 'unknown' };
        }
    }
    async forwardPeerChannel(sender, op, report) {
        const served = this.settingsValue.serves;
        this.syncPeerBindings();
        const memberBinding = this.peerChannels.binding('served:' + sender);
        if (!memberBinding || !served?.members.includes(sender) || !this.d.signedPost || !this.d.handleOf)
            return { ok: false, code: 'not-granted' };
        if (await this.d.peerHostMatches?.(served.url, served.key) !== true || this.settingsValue.serves !== served || this.peerChannels.binding('served:' + sender) !== memberBinding)
            return { ok: false, code: 'unavailable' };
        try {
            return await this.d.signedPost(served.url, '/a2a/superagent-team', { op, member: this.d.handleOf(sender), report: { ...peerObject(report), memberBinding } });
        }
        catch {
            return { ok: false, code: 'unknown' };
        }
    }
    refreshPeerTool(sender) {
        const remote = this.peerRemote(sender), team = this.peerTeam();
        if (remote && team)
            void this.postPeerMember(remote, 'peer-channel-refresh', team);
        try {
            this.d.onRolesChanged?.();
        }
        catch { /* The next tool sync will read the committed grant. */ }
    }
    async checkPeerDecision(id, option) {
        const card = this.decisions.get(id);
        if (card !== undefined && resolveOption(card.options, option) === PEER_CHANNEL_DECLINE)
            return true;
        const target = this.decisions.get(id)?.observerBinding?.target;
        if (target?.kind !== 'peer-channel')
            return false;
        this.syncPeerBindings();
        if (!this.peerTargetCurrent(target))
            return false;
        const remoteSender = this.peerRemote(target.sender);
        if (remoteSender !== undefined) {
            if (await this.d.peerHostMatches?.(remoteSender.url, remoteSender.key) !== true)
                return false;
            const sender = await this.postPeerMember(remoteSender, 'peer-channel-binding', target.team);
            if (sender.ok !== true || typeof sender.binding !== 'string' || sender.binding !== target.senderReceivingBinding)
                return false;
        }
        const remote = this.peerRemote(target.recipient);
        if (remote === undefined)
            return target.receivingBinding === undefined;
        if (await this.d.peerHostMatches?.(remote.url, remote.key) !== true)
            return false;
        const answer = await this.postPeerMember(remote, 'peer-channel-binding', target.team);
        return answer.ok === true && typeof answer.binding === 'string' && answer.binding === target.receivingBinding;
    }
    issuePeerGrant(target, card, by, at) {
        this.syncPeerBindings();
        if (!card.observerBinding || !this.peerTargetCurrent(target))
            return false;
        this.peerChannels.approve(target, card.observerBinding.generation, card.id, by, Date.parse(at));
        this.refreshPeerTool(target.sender);
        return this.eligiblePeerGrants(target.sender, Date.parse(this.now()), target.senderReceivingBinding).some(row => row.id === card.observerBinding?.generation);
    }
    eligiblePeerGrants(sender, now, memberBinding) {
        this.syncPeerBindings();
        if (!Number.isFinite(now) || this.settingsValue.paused)
            return [];
        return this.peerChannels.grants().filter(row => row.sender === sender && row.senderReceivingBinding === memberBinding && !row.revoked && now >= row.approvedAt &&
            now < row.approvedAt + PEER_CHANNEL_LIFETIME && this.peerTargetCurrent(row));
    }
    peerGrantViews(sender) {
        const now = Date.parse(this.now());
        if (!this.settingsValue.serves?.members.includes(sender))
            return this.eligiblePeerGrants(sender, now).map(peerGrantView);
        this.syncPeerBindings();
        const cached = this.servedPeerGrants.get(sender);
        return cached !== undefined && cached.binding === this.peerChannels.binding('served:' + sender) ? cached.grants.filter(grant => grant.expiresAt > now) : [];
    }
    async refreshPeerGrants(sender) {
        if (!this.settingsValue.serves?.members.includes(sender))
            return this.peerGrantViews(sender);
        this.syncPeerBindings();
        const binding = this.peerChannels.binding('served:' + sender);
        if (!binding)
            return [];
        const answer = await this.forwardPeerChannel(sender, 'peer-channel-list');
        this.syncPeerBindings();
        if (binding !== this.peerChannels.binding('served:' + sender))
            return [];
        SuperagentHost.touch(this.servedPeerGrants, sender, { binding, grants: answer.ok === true && Array.isArray(answer.grants) ? answer.grants.filter(validPeerGrantView).map(({ id, ticketId, recipient, expiresAt }) => ({ id, ticketId, recipient, expiresAt })) : [] });
        this.d.onRolesChanged?.();
        return this.peerGrantViews(sender);
    }
    peerChannelAdmin(by, op, id, reason) {
        if (by !== undefined && !this.isObserver(by) && (by !== this.settingsValue.router || op !== 'audit'))
            return { ok: false, code: 'not-authorized' };
        if (!this.peerChannels.ready)
            return { ok: false, code: 'storage' };
        if (op === 'revoke' && typeof id === 'string') {
            const grant = this.peerChannels.grants().find(row => row.id === id);
            const explanation = typeof reason === 'string' ? reason.trim() : '';
            if (explanation.length > 500)
                return { ok: false, code: 'reason' };
            try {
                if (!grant || !this.peerChannels.revoke(id, by ?? 'owner', Date.parse(this.now()), explanation))
                    return { ok: false, code: 'not-granted' };
                this.refreshPeerTool(grant.sender);
                return { ok: true };
            }
            catch {
                return { ok: false, code: 'storage' };
            }
        }
        if (op === 'audit' && typeof id === 'string') {
            if (!this.store.tickets.get(id))
                return { ok: false, code: 'not-yours' };
            return { ok: true, messages: this.peerChannels.audit(id).map(({ payload, status }) => ({ ...payload, status })) };
        }
        return op === 'list' ? { ok: true, grants: this.peerChannels.grants().map(row => ({ ...peerGrantView(row), sender: row.sender, revoked: row.revoked ?? null })) } : { ok: false, code: 'op' };
    }
    async teamMessage(sender, raw, reconcile = false, memberBinding) {
        if (this.settingsValue.serves?.members.includes(sender))
            return this.forwardPeerChannel(sender, reconcile ? 'peer-channel-status' : 'peer-channel-message', raw);
        const args = peerObject(raw);
        if (typeof args?.to !== 'string' || !peerMessageId(args.message_id) || (args.ticket_id !== undefined && typeof args.ticket_id !== 'string'))
            return { ok: false, code: 'arguments' };
        let now = Date.parse(this.now());
        this.syncPeerBindings();
        const owner = 'out:' + sender, id = args.message_id, to = this.resolvePeer(args.to);
        const prior = this.peerChannels.find(owner, id);
        if (prior !== undefined && (!this.peerAssignment(sender, prior.payload.ticketId) || prior.payload.recipient !== (to ?? args.to) ||
            (args.ticket_id !== undefined && prior.payload.ticketId !== args.ticket_id)))
            return { ok: false, code: 'not-granted' };
        const active = this.eligiblePeerGrants(sender, now, memberBinding);
        if (reconcile) {
            if (!prior)
                return { ok: false, code: 'not-granted' };
            const grant = active.find(row => row.id === prior.payload.grantId);
            if (prior.status === 'unknown' && grant !== undefined) {
                const remote = this.peerRemote(grant.recipient);
                if (remote !== undefined)
                    await this.reconcileRemotePeer(grant, remote, owner, id, memberBinding);
                else {
                    const status = this.d.peerDeliveryStatus?.(grant.recipient, prior.payload, grant.recipientBinding);
                    if (status === 'queued' || status === 'refused')
                        try {
                            this.peerChannels.finish(owner, id, status);
                        }
                        catch { /* unknown */ }
                }
            }
            return { ok: true, status: this.peerChannels.find(owner, id)?.status ?? 'unknown', messageId: id };
        }
        const payload = peerPayload(args);
        if (!payload)
            return { ok: false, code: 'payload' };
        if (prior !== undefined) {
            if (!active.some(row => row.id === prior.payload.grantId))
                return { ok: false, code: 'not-granted' };
            return JSON.stringify(peerPayload(prior.payload)) === JSON.stringify(payload)
                ? { ok: true, status: prior.status, messageId: id, replayed: true } : { ok: false, code: 'conflict' };
        }
        const matching = active.filter(row => row.recipient === to && (args.ticket_id === undefined || row.ticketId === args.ticket_id));
        if (new Set(matching.map(row => row.ticketId)).size > 1)
            return { ok: false, code: 'ticket-required' };
        const grant = matching.sort((a, b) => b.approvedAt - a.approvedAt)[0];
        if (!grant)
            return { ok: false, code: 'not-granted' };
        const remote = this.peerRemote(grant.recipient);
        if (remote === undefined && !this.memberAccepting(grant.recipient))
            return { ok: false, code: 'member-accept', error: MEMBER_ACCEPT_REFUSAL };
        // The waits come first: a remote host's card, or a seat of this host that sleeps loading again. A sender on another host
        // (it comes with its binding) waits 15 seconds for this answer: a longer load would tell it one thing and do another.
        if (remote === undefined)
            await this.d.awaken?.(grant.recipient, memberBinding === undefined ? undefined : 10_000);
        else if (await this.d.peerHostMatches?.(remote.url, remote.key) !== true)
            return { ok: false, code: 'unavailable' };
        now = Date.parse(this.now());
        if (!this.eligiblePeerGrants(sender, now, memberBinding).some(row => row.id === grant.id))
            return { ok: false, code: 'not-granted' };
        // Another call may have reserved this id meanwhile.
        const concurrent = this.peerChannels.find(owner, id);
        if (concurrent !== undefined)
            return concurrent.payload.grantId === grant.id && JSON.stringify(peerPayload(concurrent.payload)) === JSON.stringify(payload)
                ? { ok: true, status: concurrent.status, messageId: id, replayed: true } : { ok: false, code: 'conflict' };
        if (payload.file !== undefined && (remote !== undefined || this.d.peerSharedFiles?.(sender, grant.recipient) !== true))
            return { ok: false, code: 'shared-files-unverified' };
        const message = { id, grantId: grant.id, team: grant.team, ticketId: grant.ticketId, sender, recipient: grant.recipient,
            ...(grant.receivingBinding !== undefined ? { receivingBinding: grant.receivingBinding } : {}), at: now, ...payload };
        // Authorization and audit commit precede the first queue operation, without an async gap.
        try {
            this.peerChannels.reserve(owner, message);
        }
        catch {
            return { ok: false, code: 'storage' };
        }
        try {
            let status;
            if (remote === undefined)
                status = this.d.deliverPeerMessage?.(grant.recipient, message, grant.recipientBinding) ?? 'refused';
            else {
                const answer = await this.postPeerMember(remote, 'peer-channel-message', grant.team, message);
                status = answer.ok === true && answer.status === 'queued' ? 'queued'
                    : answer.ok === true && answer.status === 'refused' || answer.ok === false &&
                        ['not-team', 'not-member', 'not-granted', 'untrusted-origin', 'op', 'unavailable', 'storage', 'member-accept'].includes(String(answer.code)) ? 'refused' : 'unknown';
            }
            if (status !== 'unknown')
                this.peerChannels.finish(owner, id, status);
        }
        catch { /* The persisted unknown is reconciled by message id, never resent. */ }
        return { ok: true, status: this.peerChannels.find(owner, id)?.status ?? 'unknown', messageId: id };
    }
    async reconcileRemotePeer(grant, remote, owner, id, memberBinding) {
        if (grant.receivingBinding === undefined)
            return;
        const current = () => this.eligiblePeerGrants(grant.sender, Date.parse(this.now()), memberBinding).some(row => row.id === grant.id) &&
            this.peerChannels.find(owner, id)?.status === 'unknown';
        try {
            if (await this.d.peerHostMatches?.(remote.url, remote.key) !== true || !current())
                return;
            const query = { id, grantId: grant.id, receivingBinding: grant.receivingBinding, nonce: randomUUID() };
            const answer = await this.postPeerMember(remote, 'peer-channel-status', grant.team, query);
            const status = verifyPeerStatus(grant.team, remote.ref.replace(/@[0-9a-f]{8}$/, ''), query, answer, remote.key);
            if (status !== undefined && current())
                this.peerChannels.finish(owner, id, status);
        }
        catch { /* An unavailable target or journal leaves the prior outcome unknown. */ }
    }
    async peerRemoteOperation(op, handle, key, raw) {
        const member = this.settings.remoteMembers.find(row => row.platform !== PI_PLATFORM && row.key === key && row.ref.replace(/@[0-9a-f]{8}$/, '') === handle);
        if (!member)
            return { ok: false, code: 'not-member' };
        const binding = peerObject(raw)?.memberBinding;
        if (typeof binding !== 'string')
            return { ok: false, code: 'not-granted' };
        if (op === 'peer-channel-list')
            return { ok: true, grants: this.eligiblePeerGrants(member.ref, Date.parse(this.now()), binding).map(peerGrantView) };
        if (op === 'peer-channel-message' || op === 'peer-channel-status')
            return this.teamMessage(member.ref, raw, op === 'peer-channel-status', binding);
        if (op === 'peer-channel-propose') {
            const args = peerObject(raw);
            if (typeof args?.ticket_id !== 'string' || typeof args.to !== 'string' || typeof args.reason !== 'string')
                return { ok: false, code: 'arguments' };
            return this.proposePeerChannel(member.ref, args.ticket_id, args.to, args.reason);
        }
        return { ok: false, code: 'op' };
    }
    async peerMemberDelivery(op, member, signerKey, team, raw, awake = false) {
        const served = this.settingsValue.serves;
        if (!served || served.key !== signerKey || served.team === undefined || served.team !== team)
            return { ok: false, code: 'not-team' };
        const local = typeof member === 'string' ? this.d.localSessionOf?.(member) : undefined;
        this.syncPeerBindings();
        const binding = local === undefined ? undefined : this.peerChannels.binding('served:' + local);
        if (!local || !binding || !served.members.includes(local))
            return { ok: false, code: 'not-member' };
        if (op === 'peer-channel-binding')
            return { ok: true, binding };
        if (op === 'peer-channel-refresh') {
            unattended(this.d.logger, 'superagent: reading what a member may write to', () => this.refreshPeerGrants(local));
            return { ok: true };
        }
        if (op === 'peer-channel-status') {
            const query = readPeerStatusQuery(raw);
            if (query === undefined || query.receivingBinding !== binding)
                return { ok: false, code: 'not-granted' };
            const owner = 'in:' + signerKey + ':' + local + ':' + query.grantId;
            const prior = this.peerChannels.find(owner, query.id);
            if (prior !== undefined && (prior.payload.receivingBinding !== binding || prior.payload.team !== team))
                return { ok: false, code: 'not-granted' };
            if (prior?.status === 'unknown' && this.d.peerDeliveryStatus?.(local, prior.payload, binding) === 'queued') {
                try {
                    this.peerChannels.finish(owner, query.id, 'queued');
                }
                catch { /* unknown */ }
            }
            return { ok: true, status: this.peerChannels.find(owner, query.id)?.status ?? 'unknown' };
        }
        const message = readPeerMessage(raw);
        if (!message || message.file !== undefined || message.team !== team || message.receivingBinding !== binding ||
            message.recipient.replace(/@[0-9a-f]{8}$/, '') !== member)
            return { ok: false, code: 'not-granted' };
        const owner = 'in:' + signerKey + ':' + local + ':' + message.grantId;
        const prior = this.peerChannels.find(owner, message.id);
        if (prior && JSON.stringify(prior.payload) !== JSON.stringify(message))
            return { ok: false, code: 'conflict' };
        if (op !== 'peer-channel-message')
            return { ok: false, code: 'op' };
        if (prior)
            return { ok: true, status: prior.status, replayed: true };
        if (!this.memberAccepting(local))
            return { ok: false, code: 'member-accept', error: MEMBER_ACCEPT_REFUSAL };
        // As in teamMessage, the wait comes first, and all of the above is checked again after it. The sending host waits 15 seconds.
        if (!awake) {
            await this.d.awaken?.(local, 10_000);
            return this.peerMemberDelivery(op, member, signerKey, team, raw, true);
        }
        try {
            this.peerChannels.reserve(owner, message);
        }
        catch {
            return { ok: false, code: 'storage' };
        }
        try {
            const status = this.d.deliverPeerMessage?.(local, message, binding) ?? 'refused';
            if (status !== 'unknown')
                this.peerChannels.finish(owner, message.id, status);
        }
        catch { /* accepted but unconfirmed remains unknown */ }
        return { ok: true, status: this.peerChannels.find(owner, message.id)?.status ?? 'unknown' };
    }
    observerTargetAvailable(card) {
        const target = card.observerBinding?.target;
        if (target?.kind === 'peer-channel') {
            this.syncPeerBindings();
            return this.peerTargetCurrent(target);
        }
        if (target?.kind === 'observer-receipt')
            return card.source === 'observer' && card.by === target.session && card.observerBinding?.proposer === target.session && this.isObserver(target.session) && this.named.seatIdOf(target.session) === target.seatId;
        if (target?.kind === 'router-receipt')
            return card.source === 'router' && this.settingsValue.router === target.session;
        if (target?.kind === 'credential-ack')
            return card.source === 'health' && card.by === 'credential:' + target.supervised && card.options[target.optionIndex] === '知道了';
        if (target?.kind !== 'ticket-answer' || card.source !== 'ticket' || card.ticketId !== target.ticketId)
            return false;
        const ticket = this.store.tickets.get(target.ticketId);
        return ticket !== undefined && ticket.ended === undefined && ticket.attention?.id === target.questionVersion
            && !this.questionGate.held(target.ticketId) && this.executor.memberOfTicket(target.ticketId)?.member === target.member
            && this.settings.members.includes(target.member);
    }
    /** Exact local member identities only; display names and remote handles never grant approval. */
    isDecisionApprover(session) {
        return this.settings.members.includes(session) && this.roleOf(session) === 'member' && !this.isAssistant(session) && (this.settingsValue.approvers ?? []).includes(session);
    }
    observerCheck(card, session, now, recovering = false) {
        if (!this.decisions.observerStorageReady || this.store.loadError !== undefined)
            return 'storage';
        const stamps = this.decisions.observerHistory().map(row => Date.parse(row.observerDecision.at));
        if (stamps.some(at => !Number.isFinite(at) || at > now))
            return 'clock';
        const target = card.observerBinding?.target;
        const seatId = this.named.seatIdOf(session);
        return observerRefusal(card, { observer: this.isObserver(session), approver: this.isDecisionApprover(session), identityKnown: seatId !== undefined,
            sameSeat: target?.kind === 'observer-receipt' && seatId === target.seatId, session, paused: this.settingsValue.paused,
            rule: this.settingsValue.observerDecides, now, used: stamps.filter(at => at > now - OBSERVER_QUOTA_WINDOW_MS).length,
            pending: true, targetAvailable: this.observerTargetAvailable(card),
        }, recovering);
    }
    observerDecisionCards(session) {
        if (!this.isObserver(session) && !this.isDecisionApprover(session))
            return { ok: false, code: 'not-observer', error: 'In Team settings, name a local member or observer in approvers; use the full a2a_whoami node.id (session-…). Eligible observer cards also require observerDecides.' };
        const now = Date.parse(this.now());
        if (!this.decisions.observerStorageReady)
            return { ok: false, code: 'storage' };
        return { ok: true, cards: this.decisions.open().map(card => observerCardView(card, this.observerCheck(card, session, now))) };
    }
    observerOrApproverDecide(session, id, generation, option, reason) {
        const card = this.decisions.get(id);
        if (card?.source !== 'observer' && (!this.isObserver(session) || card?.source === 'outbound'))
            return this.approverDecide(session, id, option, reason);
        let audited = false;
        const audit = (verdict) => {
            if (audited)
                return true;
            try {
                this.decisions.auditObserverAttempt(card, { id, session, role: card?.source === 'observer' && this.isDecisionApprover(session) ? 'approver' : this.toolRoleOf(session) ?? 'unassigned', at: this.now(), generation, option, reason, verdict });
                audited = true;
                return true;
            }
            catch {
                return false;
            }
        };
        const refuse = (code) => {
            const result = audit(code) ? code : 'audit';
            return { ok: false, code: result, ...(result === 'not-approver' ? { error: 'The browser owner must name this local member or observer in Team settings → approvers, using the full a2a_whoami node.id (session-…). Eligible observer cards also require observerDecides.' } : {}) };
        };
        if (!this.decisions.observerStorageReady)
            return refuse('storage');
        if (typeof generation !== 'string' || card?.observerBinding?.generation !== generation)
            return refuse('stale');
        const choice = resolveOption(card.options, option);
        const index = choice === undefined ? -1 : card.options.indexOf(choice);
        if (card.observerBinding.target.kind === 'observer-receipt') {
            const access = this.observerCheck(card, session, Date.parse(this.now()), true);
            if (access !== undefined)
                return refuse(access);
        }
        const words = typeof reason === 'string' ? reason.trim() : '';
        if (words === '' || [...words].length > 500)
            return refuse('reason');
        const recorded = card.observerDecision;
        if (recorded !== undefined)
            return recorded.session === session && recorded.option === index
                ? (audit('replayed') ? { ok: true, decisionId: recorded.id, state: recorded.state, replayed: true } : { ok: false, code: 'audit' }) : refuse('stale');
        if (!observerOptions(card).some(item => item.index === index))
            return refuse('choice');
        const at = this.now();
        const why = this.observerCheck(card, session, Date.parse(at));
        if (why !== undefined)
            return refuse(why);
        const decision = { id: 'observer-' + generation, teamId: this.d.decisionTeamId ?? '', cardId: card.id, generation, human: false, role: card.observerBinding.target.kind === 'observer-receipt' ? 'approver' : 'observer', session, name: this.displayName(session),
            at, option: index, reason: words, level: card.level, target: card.observerBinding.target, state: 'pending' };
        if (!audit('eligible-intent'))
            return { ok: false, code: 'audit' };
        try {
            if (!this.decisions.commitObserverDecision(card, decision))
                return refuse('stale');
        }
        catch {
            return refuse('storage');
        }
        const committed = this.decisions.get(id);
        this.advanceObserverDecision(committed);
        if (committed.source === 'router' || committed.source === 'observer') {
            const chosenLabel = committed.options[decision.option] ?? '';
            this.notifyCardHolders(committed, `card-notice:decided:${committed.id}:observer:${decision.generation}`, `[决策卡停手注] 卡 ${committed.id} 已由观察者/审批人决为「${chosenLabel}」，请按最新裁定核对当前工单，若与原预期不符或已决为不做请停止按 ${committed.id} 执行，并用 a2a_ticket_read kind=card card_id=${committed.id} 确认。`, at);
        }
        return { ok: true, decisionId: decision.id, state: this.decisions.get(id)?.observerDecision?.state ?? 'unknown' };
    }
    ticketObserverReceipt(decision) {
        const target = decision.target;
        return target.kind === 'ticket-answer' && this.store.tickets.get(target.ticketId)?.inputs.some(input => isObserverAnswerReceipt(input, decision, target.questionVersion)) === true;
    }
    advanceObserverDecision(card) {
        const decision = card.observerDecision;
        if (decision === undefined || (decision.state !== 'pending' && decision.state !== 'attempting'))
            return;
        try {
            if (decision.state === 'attempting') {
                const peerApplied = decision.target.kind === 'peer-channel' && this.peerChannels.grants().some(row => row.id === decision.generation && row.cardId === card.id && row.by === decision.session);
                this.decisions.updateObserverDecision(card, { ...decision, state: this.ticketObserverReceipt(decision) || peerApplied ? 'applied' : 'unknown' });
                return;
            }
            if (decision.teamId !== (this.d.decisionTeamId ?? '') || decision.correction !== undefined || this.observerCheck(card, decision.session, Date.parse(this.now()), true) !== undefined) {
                this.decisions.updateObserverDecision(card, { ...decision, state: 'failed' });
                return;
            }
            if (!this.decisions.updateObserverDecision(card, { ...decision, state: 'attempting' }))
                return;
            const active = this.decisions.get(card.id);
            if (active?.observerDecision?.id !== decision.id)
                return;
            const applied = this.applyObserverDecision(active, decision);
            if (this.decisions.updateObserverDecision(active, { ...decision, state: applied ? 'applied' : 'failed' }) && applied)
                this.tellObserverRecipient(decision);
        }
        catch {
            this.d.logger.warn('superagent: observer decision %s requires reconciliation', decision.id);
        }
    }
    applyObserverDecision(card, decision) {
        if (card.observerDecision?.id !== decision.id || card.observerDecision.state !== 'attempting' || decision.human !== false
            || decision.teamId !== (this.d.decisionTeamId ?? '') || card.observerBinding?.generation !== decision.generation || !this.observerTargetAvailable(card))
            return false;
        const target = decision.target;
        if (target.kind === 'credential-ack') {
            if (decision.option !== target.optionIndex)
                return false;
            this.healthReminders.decided(card.id, '知道了', Date.parse(decision.at));
            return true;
        }
        if (target.kind === 'router-receipt' || target.kind === 'observer-receipt')
            return true; // The structured receipt becomes readable when its applied state commits.
        if (target.kind === 'peer-channel')
            return decision.option !== 0 || this.issuePeerGrant(target, card, decision.session, decision.at);
        return this.store.atomic(() => {
            const ticket = this.store.tickets.get(target.ticketId);
            if (ticket === undefined || ticket.ended !== undefined || ticket.attention?.id !== target.questionVersion)
                return false;
            if (this.ticketObserverReceipt(decision))
                return true;
            ticket.inputs.push(observerAnswerNote(decision, target.questionVersion));
            delete ticket.attention;
            ticket.updatedAt = decision.at;
            this.store.tickets.save(ticket);
            return true;
        });
    }
    tellObserverRecipient(decision) {
        const target = decision.target;
        if (target.kind === 'credential-ack' || target.kind === 'peer-channel')
            return;
        const session = target.kind === 'router-receipt' || target.kind === 'observer-receipt' ? target.session : target.member;
        const locator = target.kind === 'router-receipt' ? 'superagent_read kind=decision-receipts' : target.kind === 'observer-receipt' ? 'a2a_ticket_read kind=decision-receipts' : 'a2a_ticket_read kind=decision-receipts ticket_id=' + target.ticketId;
        try {
            this.d.deliverToSession(session, '[superagent observer decision receipt] ' + decision.id + ' · read ' + locator + '. This is a team fact and grants no authority.');
        }
        catch {
            this.d.logger.warn('superagent: observer receipt %s is stored, wake unconfirmed', decision.id);
        }
    }
    /**
     * #931 A (design §5): whoever received the observer's decision learns that the owner corrected it. A member's question
     * whose ticket is still open gets one host note on that ticket, delivered as any later input is; a router or an observer
     * is woken to read its receipt. A decision that never reached anyone has nobody to tell.
     */
    tellObserverCorrection(card, decision, corrected, at) {
        const target = decision.target;
        if (target.kind === 'credential-ack' || target.kind === 'peer-channel')
            return;
        if (decision.state !== 'applied' && !this.ticketObserverReceipt(decision))
            return;
        if (target.kind === 'ticket-answer') {
            // An option is cut at 200 characters and says so; its place in the card's list tells two long ones apart.
            const words = (index) => { const text = card.options[index] ?? ''; return `选项 ${String(index + 1)}「${text.length > 200 ? `${text.slice(0, 200)}…` : text}」`; };
            const text = `[决策卡改判] 卡 ${card.id}：属主把观察者代决的${words(decision.option)}更正为${words(corrected)}。这是记录：不撤回已做的动作，也没有替你执行新选项；请按更正后的说法核对本单接下来的做法。`;
            const noteId = `${decision.id}:correction`;
            const noted = this.store.atomic(() => {
                const ticket = this.store.tickets.get(target.ticketId);
                if (ticket === undefined || ticket.ended !== undefined || !this.ticketObserverReceipt(decision))
                    return false;
                ticket.inputs.push(authoredNote({ id: noteId, kind: 'note', text, at }, 'host'));
                // Undelivered until it has reached the holder, as any later input on a ticket is.
                ticket.undelivered.push(noteId);
                ticket.updatedAt = at > ticket.updatedAt ? at : ticket.updatedAt;
                this.store.tickets.save(ticket);
                return true;
            });
            if (!noted)
                return;
            const fresh = this.store.tickets.get(target.ticketId);
            const running = fresh?.assignments.find(item => item.state === 'running');
            if (fresh !== undefined && running !== undefined)
                this.executor.deliver(fresh, running);
            else
                this.pass();
            return;
        }
        const locator = target.kind === 'router-receipt' ? 'superagent_read kind=decision-receipts' : 'a2a_ticket_read kind=decision-receipts';
        // A session that is not loaded answers false: the correction is stored, and only the wake is missing.
        if (this.d.deliverToSession(target.session, `[决策卡改判] ${decision.id} · the owner corrected this observer decision; read ${locator}. It records the correction, undoes nothing and grants no authority.`) === false) {
            this.d.logger.warn('superagent: correction of %s is stored, waking %s is unconfirmed', decision.id, target.session);
        }
    }
    observerDecisionReceipts(session, ticketId) {
        if (!this.decisions.observerStorageReady)
            return { ok: false, code: 'storage' };
        if (ticketId === undefined && session !== this.settingsValue.router && !this.isObserver(session))
            return { ok: false, code: 'not-router' };
        if (ticketId !== undefined && this.executor.memberOfTicket(ticketId)?.member !== session)
            return { ok: false, code: 'not-assigned' };
        const receipts = this.decisions.observerHistory().flatMap(card => {
            const decision = card.observerDecision;
            const target = decision.target;
            if (decision.teamId !== (this.d.decisionTeamId ?? '') || (ticketId === undefined ? !((target.kind === 'router-receipt' && session === this.settingsValue.router || target.kind === 'observer-receipt' && this.isObserver(session)) && target.session === session) : target.kind !== 'ticket-answer' || target.ticketId !== ticketId || target.member !== session))
                return [];
            if (decision.state !== 'applied' && !this.ticketObserverReceipt(decision))
                return [];
            return [{ decisionId: decision.id, cardId: decision.cardId, generation: decision.generation, observer: decision.name, role: decision.role ?? 'observer', human: false,
                    optionIndex: decision.option, option: card.options[decision.option], at: decision.at, ...(decision.correction === undefined ? {} : { correction: decision.correction.option, correctionAt: decision.correction.at }) }];
        });
        return { ok: true, receipts };
    }
    /** Retire ticket-bound cards from owner views, while keeping their durable decisions for audit and receipts. */
    decisionTicketOpen(card) {
        if (card.orphanStop !== undefined && !this.orphanStopCurrent(card.orphanStop))
            return false;
        const target = card.observerDecision?.target ?? card.observerBinding?.target;
        const id = card.ticketId ?? (target?.kind === 'ticket-answer' ? target.ticketId : undefined);
        if (id === undefined)
            return true;
        const ticket = this.store.tickets.get(id);
        return ticket !== undefined && ticket.ended === undefined;
    }
    /** Separate owner history from pending cards, and omit stored internal command bindings. */
    observerDecisionBoard() {
        if (!this.decisions.observerStorageReady)
            return [];
        const now = Date.parse(this.now());
        return this.decisions.observerHistory().flatMap(card => {
            if (!this.decisionTicketOpen(card))
                return [];
            const d = card.observerDecision;
            const originalAt = Date.parse(d.at);
            const inWindow = Number.isFinite(now) && now >= originalAt && now - originalAt < OBSERVER_DECISION_WINDOW_MS;
            const control = d.target.kind === 'credential-ack' && d.credentialControl === undefined;
            if (!inWindow && !control)
                return [];
            return [{ id: card.id, source: card.source, question: card.question, level: card.level, options: card.options,
                    recommended: '', observerResult: { generation: d.generation, name: d.name, role: d.role ?? 'observer', at: d.at, state: d.state, option: card.options[d.option], reason: d.reason,
                        canCorrect: inWindow && d.correction === undefined && d.state !== 'attempting',
                        ...(d.correction === undefined ? {} : { correction: card.options[d.correction.option] }),
                        ...(control ? { controlOptions: card.options.filter(option => option === CREDENTIAL_STOP || option === CREDENTIAL_BLOCK) } : {}),
                    },
                }];
        });
    }
    /** Browser owner only. Recording a correction never invokes the selected action. */
    ownerObserverDecision(id, how, generation, option, reason) {
        const card = this.decisions.get(id);
        const decision = card?.observerDecision;
        if (card === undefined || decision === undefined || typeof generation !== 'string' || decision.generation !== generation)
            return { ok: false, code: 'stale' };
        const choice = resolveOption(card.options, option);
        if (choice === undefined)
            return { ok: false, code: 'choice' };
        const index = card.options.indexOf(choice);
        const at = this.now();
        try {
            if (how === 'credential-control') {
                if (decision.target.kind !== 'credential-ack' || decision.credentialControl !== undefined || !this.observerTargetAvailable(card)
                    || (choice !== CREDENTIAL_STOP && choice !== CREDENTIAL_BLOCK))
                    return { ok: false, code: 'choice' };
                if (!this.decisions.updateObserverDecision(card, { ...decision, state: decision.state === 'pending' ? 'failed' : decision.state, credentialControl: { at, option: index } }))
                    return { ok: false, code: 'stale' };
                return { ok: true, ...this.credentialAction(card.id, decision.target.supervised, card.question, choice) };
            }
            const elapsed = Date.parse(at) - Date.parse(decision.at);
            if (decision.correction !== undefined || decision.state === 'attempting' || !Number.isFinite(elapsed) || elapsed < 0 || elapsed >= OBSERVER_DECISION_WINDOW_MS)
                return { ok: false, code: 'stale' };
            if (index === decision.option)
                return { ok: false, code: 'choice' };
            const words = typeof reason === 'string' ? reason.trim().slice(0, 500) : '';
            const corrected = { ...decision, state: decision.state === 'pending' ? 'failed' : decision.state, correction: { at, option: index, reason: words } };
            if (!this.decisions.updateObserverDecision(card, corrected))
                return { ok: false, code: 'stale' };
            if (card.source === 'router' || card.source === 'observer') {
                this.notifyCardHolders(card, `card-notice:corrected:${card.id}:${String(index)}`, `[决策卡停手注] 卡 ${card.id} 已被属主更正为「${choice}」，停止按原裁定执行，请用 a2a_ticket_read kind=card card_id=${card.id} 确认。`, at);
            }
            // The correction is a record: nothing is undone or carried out, and no request or ticket is created.
            try {
                this.tellObserverCorrection(card, decision, index, at);
            }
            catch {
                this.d.logger.warn('superagent: correction of %s is stored, telling its holder is unconfirmed', decision.id);
            }
            return { ok: true, corrected: true };
        }
        catch {
            return { ok: false, code: 'storage', error: '处理结果未确认，请核对原记录。' };
        }
    }
    requestTool(session, role, name, why) {
        if (isRootGrantRefusedName(name) || !grantableTool(role, name))
            return `${name} is not something a team session may be granted.`;
        const cls = grantClass(role);
        if (cls === undefined)
            return `${role} sessions do not accept team extra tool grants.`;
        const by = `${cls}:${name}`;
        if (this.decisions.open().some(card => card.source === 'tool' && card.by === by))
            return `A request to use ${name} is already waiting for the owner as a P0 decision card; try again after it is approved.`;
        const last = this.decisions.lastDecided('tool', by);
        if (last !== undefined && !last.decided.text.includes('批准') && Date.parse(this.now()) - Date.parse(last.decided.at) < TOOL_ASK_AGAIN_MS)
            return `The owner declined ${name} for this team at ${last.decided.at}; it is not asked about again for a day.`;
        const who = cls === 'router' ? '总工' : '成员和观察者';
        const out = this.decisions.propose({ source: 'tool', by, at: this.now(), question: `${this.displayName(session)} 申请使用工具 ${name}（不在这个角色的工具列表里），要放行给本团队的${who}吗？`,
            reason: `${why !== undefined && why.trim() !== '' ? `申请理由：${why.trim().slice(0, 300)}。` : ''}这个工具不在团队预设里，宿主确认不了它来自哪个插件、有没有沙箱。信得过提供它的插件再批准；批准后本团队的${who}都能用，可以在设置里收回。`,
            spec: { level: 'P0', options: [`批准：本团队的${who}可用 ${name}`, '拒绝'], recommended: '拒绝' } });
        return out.ok ? `A P0 decision card asks the owner whether this team's ${cls === 'router' ? 'router' : 'members'} may use ${name}; try again after it is approved.` : `The request could not be raised: ${out.error}`;
    }
    /** Apply an approved tool request: the tool joins the team's grants for that role, and the sessions' lists update now. */
    grantTool(by) {
        const colon = by.indexOf(':');
        if (colon <= 0)
            return false;
        const cls = by.slice(0, colon);
        const name = by.slice(colon + 1);
        const targetRole = cls === 'router' ? 'router' : 'member';
        // #909 §2.3 B2 / B2-4: re-check grantability at replay time so stale or whole-bundle (`a2a`/`run_code`) cards cannot escalate.
        if ((cls !== 'router' && cls !== 'member') || isRootGrantRefusedName(name) || !grantableTool(targetRole, name)) {
            this.d.logger.warn('superagent: refused stale or ungrantable tool card %s', by);
            return false;
        }
        const current = this.settingsValue.extraTools?.[cls] ?? [];
        if (current.includes(name))
            return true;
        const previous = this.settings;
        this.writeSettings({ ...this.settingsValue, extraTools: { ...(this.settingsValue.extraTools ?? {}), [cls]: [...current, name] } });
        this.settingsHistory.record(this.now(), 'owner', previous, this.settings);
        try {
            this.d.onRolesChanged?.();
        }
        catch (error) {
            this.d.logger.warn('superagent: granted tool not applied: %s', String(error));
        }
        return true;
    }
    /** A file on one of the cards, for the owner to download (C8). */
    isPeerChannelCard(id) { return this.decisions.get(id)?.source === 'peer-channel'; }
    /** #903 P0 card: whether this is a blueprint card (the decision face then takes the browser owner's proof alone, no delegate). */
    isBlueprintCard(id) { return this.decisions.get(id)?.source === 'blueprint'; }
    /** #903 P0 card: raise the card of one reviewed blueprint on this team, P0 and with no recommendation; its id. */
    proposeBlueprintCard(blueprint, question, reason) {
        const out = this.decisions.propose({ source: 'blueprint', by: blueprint, question: clip(question, 400), reason: clip(reason, 3_000), at: this.now(), spec: { level: 'P0', options: [BLUEPRINT_APPROVE, BLUEPRINT_DECLINE], recommended: '' } });
        return out.ok ? out.id : undefined;
    }
    /**
     * #903 P0 card: a new review superseded this card, so take that one card (and no other) off the owner's desk. Only an
     * undecided blueprint card is taken back; a decided, already taken back or other-source card is left alone.
     * @returns whether a card was taken back.
     */
    withdrawBlueprintCard(card) {
        const open = this.decisions.open().find(c => c.id === card && c.source === 'blueprint');
        if (open === undefined)
            return false;
        this.decisions.withdraw(card);
        return true;
    }
    /**
     * #903 P1: the blueprint was withdrawn, so take its undecided cards off the owner's desk. Every open blueprint card of
     * that blueprint is taken back, not the first one found; a card that was already decided, or already taken back, is
     * left alone. Returns how many cards were taken back.
     */
    voidBlueprintCard(blueprint) {
        const open = this.decisions.open().filter(c => c.source === 'blueprint' && c.by === blueprint);
        for (const card of open)
            this.decisions.withdraw(card.id);
        return open.length;
    }
    decisionFile(cardId, sha256) { return this.decisions.fileOf(cardId, sha256); }
    /** The cards waiting for the owner: those raised on their own, and every open question on a ticket. */
    decisionCards() {
        const onTickets = this.store.tickets.list().flatMap((ticket) => {
            if (ticket.ended !== undefined || ticket.attention === undefined)
                return [];
            // R7b: while the observer holds the question it has not reached the person.
            if (this.questionGate.held(ticket.id))
                return [];
            const id = ticketCardId(ticket.id, ticket.attention.question);
            const stored = this.decisions.get(id);
            if (stored?.ownerDecisionAttempt !== undefined)
                return [];
            // #929: a withdrawn card is closed too, but only for the question generation the owner withdrew (like a decided one, #1013):
            // the same words asked again are a new question and must reach the owner.
            if (stored?.withdrawn !== undefined && stored.withdrawn.questionVersion === ticket.attention.id)
                return [];
            const openCard = this.openTicketCard(ticket);
            // #1013: only suppress the ticket's open question when the stored decision actually matches THIS attention version;
            // a stale earlier decision or mismatched questionVersion falls back to a ticket-derived card so the owner is never stranded.
            if (openCard === undefined && stored?.decided !== undefined
                && stored.observerBinding?.target.kind === 'ticket-answer'
                && stored.observerBinding.target.ticketId === ticket.id
                && stored.observerBinding.target.questionVersion === ticket.attention.id) {
                return [];
            }
            // The person's clock (workbench-market 15) starts when the question reached them, not when the member asked.
            const reached = this.questionGate.reachedAt(ticket.id);
            const since = reached !== undefined ? { at: new Date(reached).toISOString() } : {};
            // A question asked before cards, or whose stored card is missing/stale: it has no recommendation, so it is the strictest kind.
            return [{ ...(openCard ?? { id, question: ticket.attention.question, source: 'ticket', by: '', ticketId: ticket.id, at: ticket.updatedAt, level: 'P1', options: [], recommended: '' }), ...since, title: ticket.title }];
        });
        // Owner 2026-11-23: credential cards the host closed on a timeout stay a day, so the owner sees them and may decide again.
        const autoAcked = this.decisions.autoAcked(Date.parse(this.now()) - AUTO_ACK_SHOWN_MS);
        // #888 D5 I3: cards the host took automatically stay a day too, so the owner sees them and may decide again.
        const autoApproved = this.decisions.autoApprovedSince(Date.parse(this.now()) - AUTO_ACK_SHOWN_MS);
        // M12: a waiting sender card says what listing its sender would do under the settings in force now.
        const open = this.decisions.open().filter(card => card.source !== 'ticket')
            .map(card => card.source === 'sender' ? { ...card, reason: `${senderListEffect(this.settingsValue)}\n${card.reason ?? ''}` } : card);
        return [...open, ...autoAcked, ...autoApproved, ...onTickets].filter(card => this.decisionTicketOpen(card));
    }
    /** #929 / #951 S1b: the live ticket question generation bound to a waiting decision card, if any. */
    questionVersionOfCard(card) {
        if (card.ticketId === undefined)
            return undefined;
        const target = card.observerBinding?.target;
        if (target?.kind === 'ticket-answer' && target.ticketId === card.ticketId)
            return target.questionVersion;
        const ticket = this.store.tickets.get(card.ticketId);
        if (card.autoApproved === undefined && ticket?.attention !== undefined && ticketCardId(ticket.id, ticket.attention.question) === card.id) {
            return ticket.attention.id;
        }
        return undefined;
    }
    discardPendingFiles(cardId, files, questionVersion) {
        if (this.d.discardPendingDecisionFiles === undefined || files === undefined)
            return;
        const parsed = decisionFiles(files);
        if (!parsed.ok || parsed.files.length === 0)
            return;
        this.d.discardPendingDecisionFiles({ files: parsed.files, teamId: this.d.decisionTeamId ?? '', cardId, questionVersion });
    }
    /** #929 / #951 S1b: deterministic ticket-note id/parser for a committed owner withdrawal of one exact `(cardId, version)`. */
    withdrawNoticeId(cardId, questionVersion) {
        return `withdraw-notice:${cardId}:${questionVersion ?? 'card'}`;
    }
    findPersistedWithdrawal(ticket, cardId, questionVersion) {
        const exactId = this.withdrawNoticeId(cardId, questionVersion);
        const note = ticket.inputs.find(input => input.kind === 'note' && input.id === exactId);
        if (note === undefined || note.kind !== 'note')
            return undefined;
        const match = /（原因：([\s\S]*)）$/.exec(note.text);
        if (match === null)
            return undefined;
        const reason = match[1].trim();
        if (reason === '')
            return undefined;
        // #1248: the note keeps who withdrew, so finishing an interrupted withdrawal does not move it to whoever retried.
        const { delegate } = note;
        return { at: note.at, reason, ...(typeof delegate === 'string' ? { delegate } : {}), ...(questionVersion !== undefined ? { questionVersion } : {}) };
    }
    /** #929 / #951 S1b: committed ticket answers whose attachment grant reconciliation is blocked pending target verification. */
    pendingAttachmentReconciles = new Map();
    pendingAttachmentReconcilesView() {
        return [...this.pendingAttachmentReconciles.values()];
    }
    /** #929 / #951 S1b: locate a durably committed ticket answer trigger bound to one exact `(cardId, questionVersion)`. */
    findCommittedTicketAnswer(ticketId, cardId, questionVersion) {
        const ticket = this.store.tickets.get(ticketId);
        if (ticket === undefined)
            return undefined;
        for (let i = ticket.inputs.length - 1; i >= 0; i--) {
            const input = ticket.inputs[i];
            if (input.kind !== 'trigger')
                continue;
            const trigger = this.store.triggers.get(input.triggerId);
            const raw = trigger?.meta?.decisionAnswer;
            if (trigger === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw))
                continue;
            const meta = raw;
            if (meta.cardId !== cardId)
                continue;
            const metaQv = typeof meta.questionVersion === 'string' && meta.questionVersion !== '' ? meta.questionVersion : undefined;
            if (questionVersion !== undefined && metaQv !== questionVersion)
                continue;
            const files = Array.isArray(meta.files)
                ? meta.files.filter((f) => f !== null && typeof f === 'object'
                    && typeof f.sha256 === 'string'
                    && typeof f.size === 'number'
                    && typeof f.name === 'string'
                    && typeof f.ref === 'string')
                : undefined;
            const canvas = typeof meta.canvas === 'string' && meta.canvas.trim() !== '' ? meta.canvas.trim() : undefined;
            const teamId = typeof meta.teamId === 'string' ? meta.teamId : undefined;
            return {
                trigger,
                cardId,
                ...(metaQv !== undefined ? { questionVersion: metaQv } : {}),
                at: typeof meta.at === 'string' && meta.at !== '' ? meta.at : trigger.at,
                ...(typeof meta.option === 'number' && Number.isInteger(meta.option) ? { option: meta.option } : {}),
                ...(files !== undefined && files.length > 0 ? { files } : {}),
                ...(canvas !== undefined ? { canvas } : {}),
                ...(teamId !== undefined ? { teamId } : {}),
            };
        }
        return undefined;
    }
    /** #929 / #951 S1b: idempotently complete post-commit canvas grants & decision-book persistence for a committed ticket answer, strictly pinned to the original commit-time grant target. */
    reconcileCommittedTicketAnswer(ticketId, cardId, questionVersion, knownCard) {
        const committed = this.findCommittedTicketAnswer(ticketId, cardId, questionVersion);
        if (committed === undefined)
            return undefined;
        const reconcileKey = `${ticketId}:${committed.cardId}:${committed.questionVersion ?? ''}`;
        if (committed.files !== undefined && committed.files.length > 0 && this.d.grantDecisionFiles !== undefined) {
            const liveCanvas = this.settingsValue.canvas ?? '';
            if (committed.canvas === undefined || committed.canvas === '') {
                const reason = 'committed ticket answer has no persisted original grant target; reconciliation required before granting attachments';
                this.pendingAttachmentReconciles.set(reconcileKey, { ticketId, cardId: committed.cardId, ...(committed.questionVersion !== undefined ? { questionVersion: committed.questionVersion } : {}), currentCanvas: liveCanvas, reason });
                return { ok: false, code: 'reconcile-pending', reconcileRequired: true, retryable: false, currentCanvas: liveCanvas, error: reason };
            }
            if (liveCanvas !== committed.canvas) {
                const reason = `team canvas changed after ticket answer committed (original: ${committed.canvas}, current: ${liveCanvas || 'none'}); attachments held pending reconciliation without widening visibility`;
                this.pendingAttachmentReconciles.set(reconcileKey, { ticketId, cardId: committed.cardId, ...(committed.questionVersion !== undefined ? { questionVersion: committed.questionVersion } : {}), originalCanvas: committed.canvas, currentCanvas: liveCanvas, reason });
                return { ok: false, code: 'reconcile-pending', reconcileRequired: true, originalCanvas: committed.canvas, currentCanvas: liveCanvas, error: reason };
            }
            let granted;
            try {
                granted = this.d.grantDecisionFiles({
                    files: committed.files,
                    teamId: committed.teamId ?? (this.d.decisionTeamId ?? ''),
                    cardId: committed.cardId,
                    questionVersion: committed.questionVersion,
                    canvas: committed.canvas,
                });
            }
            catch (error) {
                return { ok: false, code: 'storage', retryable: true, error: `answer committed on ticket but attachment grant could not be persisted: ${error instanceof Error ? error.message : String(error)}` };
            }
            if (!granted.ok)
                return { ok: false, code: 'storage', retryable: true, error: `answer committed on ticket but attachment grant could not be persisted: ${granted.error}` };
            this.pendingAttachmentReconciles.delete(reconcileKey);
        }
        if (knownCard !== undefined && knownCard.decided === undefined && knownCard.withdrawn === undefined) {
            if (!this.decisions.observerStorageReady) {
                this.questionTick();
                this.pass();
                return { ok: false, code: 'storage', retryable: true, error: 'decision book unavailable' };
            }
            try {
                const signer = proxyOfTrigger(committed.trigger);
                this.decisions.decide(knownCard.id, {
                    ...(signer !== undefined ? { by: 'delegate', delegate: signer } : {}),
                    at: committed.at,
                    text: committed.trigger.text,
                    ...(committed.option !== undefined ? { option: committed.option } : {}),
                    triggerId: committed.trigger.id,
                    ...(committed.files !== undefined && committed.files.length > 0 ? { files: committed.files } : {}),
                }, knownCard);
            }
            catch {
                // Ticket answer + canvas grant are already committed: NEVER roll back grants; keep them readable and ask caller to retry book save.
                this.questionTick();
                this.pass();
                return { ok: false, code: 'storage', retryable: true, error: 'answer committed on ticket but decision book could not be saved; retry to complete' };
            }
        }
        this.questionTick();
        this.pass();
        return { ok: true, ticket_id: ticketId, trigger_id: committed.trigger.id, recovered: true };
    }
    /** #929 / #951 S1b: boot-time best-effort forward reconciliation for any interrupted post-commit ticket answers. */
    reconcileCommittedTicketAnswers() {
        for (const ticket of this.store.tickets.open()) {
            for (const input of ticket.inputs) {
                if (input.kind !== 'trigger')
                    continue;
                const trigger = this.store.triggers.get(input.triggerId);
                const raw = trigger?.meta?.decisionAnswer;
                if (trigger === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw))
                    continue;
                const meta = raw;
                if (typeof meta.cardId !== 'string' || meta.cardId === '')
                    continue;
                const qv = typeof meta.questionVersion === 'string' && meta.questionVersion !== '' ? meta.questionVersion : undefined;
                const known = this.decisions.get(meta.cardId);
                const matchesKnown = known !== undefined && known.source === 'ticket' && known.ticketId === ticket.id
                    && known.decided === undefined && known.withdrawn === undefined
                    && (known.observerBinding?.target.kind !== 'ticket-answer' || qv === undefined || known.observerBinding.target.questionVersion === qv);
                try {
                    this.reconcileCommittedTicketAnswer(ticket.id, meta.cardId, qv, matchesKnown ? known : undefined);
                }
                catch (error) {
                    this.d.logger.warn('superagent: committed ticket answer %s reconciliation deferred: %s', meta.cardId, String(error));
                }
            }
        }
    }
    /**
     * The owner decides a card (decision cards C3, C4).
     * @param id - the card.
     * @param how - `approve` takes the recommendation (P2 and P3 only); `choose` names an option, or writes a decision in `note`.
     * @param option - the option chosen.
     * @param note - the owner's words, added to the decision or standing as it.
     * @returns what was filed, or why not.
     */
    decide(id, how, option, note, files, peerOwner = false, expectedQuestionVersion, proxy) {
        return this.decideCard(id, this.decisionCards().find(row => row.id === id), how, option, note, files, peerOwner, expectedQuestionVersion, proxy);
    }
    /** Shared owner-choice validation; an explicit ticket answer can name its still-open, observer-held card. */
    decideCard(id, card, how, option, note, files, peerOwner = false, expectedQuestionVersion, proxy) {
        // A credential summary card is the browser owner's alone: no delegate, and no choice without that proof.
        if (card !== undefined && isCredentialSummary(card) && (proxy !== undefined || how !== 'withdraw' && !peerOwner)) {
            return { ok: false, code: 'not-owner', error: 'this card is decided only by the browser owner' };
        }
        if (card === undefined && peerOwner && how === 'choose') {
            const known = this.decisions.get(id), target = known?.observerBinding?.target;
            if (known?.source === 'peer-channel' && target?.kind === 'peer-channel' && known.decided?.option === 0 && known.decided.by === undefined &&
                resolveOption(known.options, option) === PEER_CHANNEL_APPROVE) {
                // Reconcile an interrupted grant write using its original decision and clock.
                try {
                    return { ok: true, granted: this.issuePeerGrant(target, known, 'owner', known.decided.at), replayed: true };
                }
                catch {
                    return { ok: false, code: 'storage' };
                }
            }
        }
        // #929 / #951 S1b: recover an interrupted ticket answer whose ticket trigger already committed before attachment grant or decision book save completed.
        if (card === undefined && (how === 'choose' || how === 'approve')) {
            const known = this.decisions.get(id);
            if (known?.source === 'ticket' && known.ticketId !== undefined && known.decided === undefined && known.withdrawn === undefined) {
                const knownVersion = known.observerBinding?.target.kind === 'ticket-answer' ? known.observerBinding.target.questionVersion : undefined;
                if (expectedQuestionVersion === undefined || knownVersion === undefined || expectedQuestionVersion === knownVersion) {
                    const recovered = this.reconcileCommittedTicketAnswer(known.ticketId, known.id, knownVersion ?? expectedQuestionVersion, known);
                    if (recovered !== undefined)
                        return recovered;
                }
            }
        }
        // #929 / #951 S1b: handle retry recovery for ticket withdrawals when a newer question (even with the exact same
        // question text!) has already replaced `card`, without touching the newer generation or duplicating holder notices.
        if (card !== undefined && how === 'withdraw' && expectedQuestionVersion !== undefined) {
            const liveVersion = this.questionVersionOfCard(card);
            if (expectedQuestionVersion !== liveVersion) {
                const ticket = card.ticketId !== undefined ? this.store.tickets.get(card.ticketId) : undefined;
                const fact = ticket !== undefined ? this.findPersistedWithdrawal(ticket, card.id, expectedQuestionVersion) : undefined;
                if (fact !== undefined) {
                    const archivedId = `${card.id}@${expectedQuestionVersion}`;
                    const archived = this.decisions.get(archivedId);
                    if (archived !== undefined && archived.withdrawn === undefined && archived.decided === undefined) {
                        if (!this.decisions.observerStorageReady)
                            return { ok: false, code: 'storage', error: 'decision book unavailable' };
                        try {
                            this.decisions.ownerWithdraw(archivedId, { at: fact.at, reason: fact.reason, ...withdrawerOf(fact.delegate), questionVersion: expectedQuestionVersion }, archived);
                        }
                        catch {
                            return { ok: false, code: 'storage', error: 'decision withdrawal could not be saved; retry to complete' };
                        }
                    }
                    return { ok: true, id: card.id, state: 'withdrawn', ticket_id: card.ticketId, questionVersion: expectedQuestionVersion, recovered: true, reason: fact.reason, at: fact.at };
                }
                return { ok: false, code: 'stale', error: 'question generation changed; re-read the card before withdrawing' };
            }
        }
        // #929 / #951 S1b: recover an interrupted withdrawal where either (a) the exact `(cardId, questionVersion)` ticket
        // withdrawal committed before `decisions.ownerWithdraw` failed, or (b) an observer-armed withdraw reservation survived
        // a ticket-store failure/crash before committing.
        if (card === undefined && how === 'withdraw') {
            const known = this.decisions.get(id);
            if (known !== undefined && known.decided === undefined && known.withdrawn === undefined) {
                if (known.source === 'ticket' && known.ticketId !== undefined) {
                    const knownVersion = known.observerBinding?.target.kind === 'ticket-answer' ? known.observerBinding.target.questionVersion : undefined;
                    if (expectedQuestionVersion !== undefined && knownVersion !== undefined && expectedQuestionVersion !== knownVersion) {
                        return { ok: false, code: 'stale', error: 'question generation changed; re-read the card before withdrawing' };
                    }
                    const targetVersion = knownVersion ?? expectedQuestionVersion;
                    const ticket = this.store.tickets.get(known.ticketId);
                    const fact = ticket !== undefined && targetVersion !== undefined ? this.findPersistedWithdrawal(ticket, known.id, targetVersion) : undefined;
                    if (fact !== undefined) {
                        if (!this.decisions.observerStorageReady)
                            return { ok: false, code: 'storage', error: 'decision book unavailable' };
                        try {
                            this.decisions.ownerWithdraw(known.id, { at: fact.at, reason: fact.reason, ...withdrawerOf(fact.delegate), ...(targetVersion !== undefined ? { questionVersion: targetVersion } : {}) }, known);
                        }
                        catch {
                            return { ok: false, code: 'storage', error: 'decision withdrawal could not be saved; retry to complete' };
                        }
                        return { ok: true, id: known.id, state: 'withdrawn', ticket_id: known.ticketId, ...(targetVersion !== undefined ? { questionVersion: targetVersion } : {}), recovered: true, reason: fact.reason, at: fact.at };
                    }
                    if (known.ownerDecisionAttempt?.kind === 'withdraw') {
                        if (ticket !== undefined && ticket.ended === undefined && ticket.attention !== undefined && (targetVersion === undefined || ticket.attention.id === targetVersion)) {
                            return this.withdrawCard(known, note ?? known.ownerDecisionAttempt.reason, expectedQuestionVersion, true, proxy);
                        }
                        try {
                            this.decisions.releaseOwnerWithdrawReservation(known.id, known.ownerDecisionAttempt.generation);
                        }
                        catch { /* best-effort cleanup */ }
                        return this.staleDecision(id);
                    }
                }
                else if (known.ownerDecisionAttempt?.kind === 'withdraw') {
                    return this.withdrawCard(known, note ?? known.ownerDecisionAttempt.reason, expectedQuestionVersion, true, proxy);
                }
            }
        }
        // The choice is durable before stopping. A caller can retry the same choice after interruption.
        if (card === undefined && how === 'choose') {
            const known = this.decisions.get(id);
            if (known?.source === 'health' && known.orphanStop !== undefined && known.decided?.orphanStopReason !== undefined
                && resolveOption(known.options, option) === '结掉' && (typeof note !== 'string' || note.trim() === '' || note === known.decided.orphanStopReason)) {
                return this.applyOrphanStop(known);
            }
        }
        // #934: say where a card that is no longer waiting went, instead of a bare refusal.
        if (card === undefined) {
            this.discardPendingFiles(id, files, expectedQuestionVersion);
            return this.staleDecision(id);
        }
        if (!this.decisions.observerStorageReady) {
            this.discardPendingFiles(card.id, files, expectedQuestionVersion);
            return { ok: false, code: 'storage', error: 'decision book unavailable' };
        }
        if (how === 'withdraw')
            return this.withdrawCard(card, note, expectedQuestionVersion, false, proxy);
        const liveVersion = this.questionVersionOfCard(card);
        if (expectedQuestionVersion !== undefined && expectedQuestionVersion !== liveVersion) {
            this.discardPendingFiles(card.id, files, expectedQuestionVersion);
            this.discardPendingFiles(card.id, files, liveVersion);
            return { ok: false, code: 'stale', error: 'question generation changed; re-read the card before deciding' };
        }
        const reject = (out) => {
            this.discardPendingFiles(card.id, files, liveVersion);
            if (expectedQuestionVersion !== undefined && expectedQuestionVersion !== liveVersion)
                this.discardPendingFiles(card.id, files, expectedQuestionVersion);
            return out;
        };
        // The owner's files, staged by the right bar or user CLI (C8 / #929): reference lines, added below the decision.
        const parsedFiles = decisionFiles(files);
        if (!parsedFiles.ok)
            return reject(parsedFiles);
        const attached = parsedFiles.files;
        // #929 / #951 S1b: on a real host with attachment grants, every ticket-card attachment must bind to the live questionVersion.
        if (card.ticketId !== undefined && attached.length > 0 && this.d.grantDecisionFiles !== undefined) {
            if (typeof expectedQuestionVersion !== 'string' || expectedQuestionVersion.trim() === '' || liveVersion === undefined || expectedQuestionVersion !== liveVersion) {
                return reject({ ok: false, code: 'stale', error: 'questionVersion is required and must match the live ticket question when attaching files' });
            }
        }
        const words = typeof note === 'string' ? note.trim() : '';
        if (words.length > DECISION_NOTE_MAX)
            return reject({ ok: false, code: 'text', error: `a decision's words are at most ${String(DECISION_NOTE_MAX)} characters` });
        let chosen;
        if (how === 'approve') {
            if (!oneClick(card.level) || card.recommended === '')
                return reject({ ok: false, code: 'needs-choice', error: `a ${card.level} decision needs an option chosen, not one click` });
            // #888 D3: a recommendation that needs input is never one click, whatever came with the request.
            if (recommendedNeedsInput(card))
                return reject({ ok: false, code: 'needs-input', error: 'the recommended option needs you to fill something in: choose it and fill it in' });
            chosen = card.recommended;
        }
        else if (how === 'choose') {
            // #923: the option by its exact text, its id (o2) or its number (2).
            const named = resolveOption(card.options, option);
            if (named !== undefined)
                chosen = named;
            else if (option === undefined || option === null || option === '') {
                if (words === '')
                    return reject({ ok: false, code: 'choice', error: 'choose an option, or write your decision' });
                chosen = '';
            }
            else
                return reject({ ok: false, code: 'choice', error: `that is not one of the options: give its text, its id (o1..o${String(card.options.length)}) or its number (1..${String(card.options.length)})` });
        }
        else
            return reject({ ok: false, code: 'how', error: 'how must be approve, choose or withdraw' });
        // #888 D3: an option that needs input is chosen only with it (the owner's own free-text decision, no option, stays open).
        const required = chosen === '' ? undefined : inputFor(card, chosen);
        if (required !== undefined) {
            if (required.kind !== 'file' && words === '')
                return reject({ ok: false, code: 'needs-input', error: `「${chosen}」需要你填写：${required.prompt}` });
            if (required.kind !== 'text' && attached.length === 0)
                return reject({ ok: false, code: 'needs-input', error: `「${chosen}」需要你附上文件：${required.prompt}` });
            if (required.kind !== 'text' && this.d.verifyDecisionFiles === undefined && this.d.blobExists !== undefined && attached.some(file => this.d.blobExists(file.sha256) !== true))
                return reject({ ok: false, code: 'needs-input', error: 'an attached file is no longer on the file channel; stage it again' });
        }
        if (card.source === 'peer-channel' && attached.length > 0)
            return reject({ ok: false, code: 'choice' });
        // #929 / #951 S1b: read-only pre-commit verification (ZERO blobStore writes before commit so failures/crashes never
        // leave newly visible canvas grants, and committed answers never have their grants rolled back to unreadable).
        if (attached.length > 0 && this.d.verifyDecisionFiles !== undefined) {
            const verified = this.d.verifyDecisionFiles({
                files: attached,
                teamId: this.d.decisionTeamId ?? '',
                cardId: card.id,
                questionVersion: liveVersion,
                canvas: this.settingsValue.canvas ?? '',
            });
            if (!verified.ok)
                return reject({ ok: false, code: verified.code, error: verified.error });
        }
        const grantAfterCommit = () => {
            if (attached.length === 0 || this.d.grantDecisionFiles === undefined)
                return { ok: true };
            try {
                const out = this.d.grantDecisionFiles({
                    files: attached,
                    teamId: this.d.decisionTeamId ?? '',
                    cardId: card.id,
                    questionVersion: liveVersion,
                    canvas: this.settingsValue.canvas ?? '',
                });
                return out.ok ? { ok: true } : { ok: false, error: out.error };
            }
            catch (error) {
                return { ok: false, error: error instanceof Error ? error.message : String(error) };
            }
        };
        // The first line stays exactly 决定：<option>; readers of decided.text depend on it.
        const answer = [...(chosen !== '' ? [`决定：${chosen}`] : []), ...(words !== '' ? [`说明：${words}`] : []), ...attached.map(file => file.ref)].join('\n');
        const withFiles = attached.length > 0 ? { files: attached } : {};
        // #935 review B1/B2: the option is recorded by its position, so readers never guess it back from the text, where a
        // note or a words-only decision can look like another option.
        const optionAt = chosen === '' ? -1 : card.options.indexOf(chosen);
        const choice = optionAt >= 0 ? { option: optionAt } : {};
        const at = this.now();
        const { title: _title, ...stored } = card;
        // #1248: an owner delegate's decision has the owner's effect and is recorded as the delegate's.
        const signer = proxy === undefined ? undefined : proxyName(proxy);
        const decider = signer === undefined ? {} : { by: 'delegate', delegate: signer };
        if (card.source === 'peer-channel') {
            if (!peerOwner)
                return reject({ ok: false, code: 'not-owner' });
            const target = card.observerBinding?.target;
            if (target?.kind !== 'peer-channel' || optionAt === 0 && !this.observerTargetAvailable(card))
                return reject({ ok: false, code: 'not-granted' });
            if (optionAt < 0 || attached.length > 0)
                return reject({ ok: false, code: 'choice' });
            try {
                this.decisions.decide(card.id, { ...decider, at, text: answer, ...choice }, stored);
                return { ok: true, granted: optionAt === 0 && this.issuePeerGrant(target, card, 'owner', at) };
            }
            catch {
                return { ok: false, code: 'storage' };
            }
        }
        // #903 P0 card: a blueprint a delegate asked for, reviewed pass. Only the browser owner decides it (the face proves that and
        // says so with peerOwner); everything it rests on is looked at again before the one execution is taken.
        if (card.source === 'blueprint') {
            if (!peerOwner)
                return reject({ ok: false, code: 'not-owner', error: 'a blueprint card is decided only by the browser owner' });
            if (optionAt < 0 || attached.length > 0)
                return reject({ ok: false, code: 'choice', error: `choose ${BLUEPRINT_APPROVE} or ${BLUEPRINT_DECLINE}; this card takes no words or files in place of a choice` });
            const cards = this.d.blueprintCards;
            if (cards === undefined)
                return reject({ ok: false, code: 'unavailable', error: 'this host cannot run blueprint cards' });
            if (chosen === BLUEPRINT_DECLINE) {
                try {
                    this.decisions.decide(card.id, { ...decider, at, text: answer, ...choice }, stored);
                }
                catch {
                    return { ok: false, code: 'storage' };
                }
                cards.declined(card.by, card.id);
                return { ok: true, approved: false };
            }
            const claimed = cards.claim(card.by, card.id);
            if (!claimed.ok)
                return reject({ ok: false, code: claimed.code, error: claimed.error });
            try {
                this.decisions.decide(card.id, { ...decider, at, text: answer, ...choice }, stored);
            }
            catch {
                cards.release(card.by, card.id);
                return { ok: false, code: 'storage', error: 'the decision could not be saved; nothing ran' };
            }
            unattended(this.d.logger, `superagent: the blueprint of card ${card.id}`, () => cards.run(card.by, card.id, `owner browser P0 card ${card.id} hash ${claimed.entry.hash.slice(0, 12)}`));
            return { ok: true, approved: true, claimed: true };
        }
        if (card.source === 'health' && card.orphanStop !== undefined) {
            if (optionAt < 0 || attached.length > 0)
                return reject({ ok: false, code: 'choice', error: 'choose 结掉 or 保留; this card takes no files' });
            if (!this.orphanStopCurrent(card.orphanStop))
                return reject({ ok: false, code: 'stale', error: 'the original assignment is no longer an orphan' });
            const reason = chosen === '结掉' ? (typeof note === 'string' && words !== '' ? note : card.orphanStop.reason) : undefined;
            try {
                this.decisions.decide(card.id, { ...decider, at, text: answer, ...choice, ...(reason === undefined ? {} : { orphanStopReason: reason }) }, stored);
            }
            catch {
                return { ok: false, code: 'storage', retryable: true, error: 'the decision could not be saved' };
            }
            return reason === undefined ? { ok: true, stopped: false } : this.applyOrphanStop(this.decisions.get(card.id));
        }
        // A health reminder's decision is a dismissal: it opens no ticket and answers no question (reliability R7).
        if (card.source === 'health') {
            this.decisions.decide(card.id, { ...decider, at, text: answer, ...choice, ...withFiles }, stored);
            const granted = grantAfterCommit();
            if (!granted.ok)
                return { ok: false, code: 'storage', retryable: true, error: `decision saved but attachment grant failed: ${granted.error}` };
            this.healthReminders.decided(card.id, chosen, Date.parse(at), card.by === 'health' ? card.reason : undefined);
            // Owner ruling 2026-11-23 (ticket 4351d67f): on a credential-access card the owner's own choice acts. Only this
            // owner route reaches here; the timeout writes 「知道了」 without it, and an approver may decide outbound cards only.
            const audited = /^credential(?:-full)?:(.+)$/s.exec(card.by)?.[1];
            if (audited !== undefined && (chosen === CREDENTIAL_STOP || chosen === CREDENTIAL_BLOCK))
                return { ok: true, ...this.credentialAction(card.id, audited, card.question, chosen) };
            return { ok: true };
        }
        // Staffing changes (S1a): the team's confirmation of a change; the host's executor carries it out once all agree.
        if (card.source === 'staffing') {
            this.decisions.decide(card.id, { ...decider, at, text: answer, ...choice, ...withFiles }, stored);
            const granted = grantAfterCommit();
            if (!granted.ok)
                return { ok: false, code: 'storage', retryable: true, error: `decision saved but attachment grant failed: ${granted.error}` };
            this.d.staffingDecided?.(card.by, this, chosen === STAFFING_CONFIRM);
            return { ok: true, confirmed: chosen === STAFFING_CONFIRM };
        }
        // Design M12: the owner takes, or not, one request from a sender the bot list does not hold.
        if (card.source === 'sender') {
            if (chosen === '')
                return reject({ ok: false, code: 'choice', error: 'choose whether to take this request' });
            this.decisions.decide(card.id, { ...decider, at, text: answer, ...choice, ...withFiles }, stored);
            const granted = grantAfterCommit();
            if (!granted.ok)
                return { ok: false, code: 'storage', retryable: true, error: `decision saved but attachment grant failed: ${granted.error}` };
            if (chosen === SENDER_DECLINE) {
                this.pass();
                return { ok: true, taken: false };
            }
            const trigger = this.store.triggers.get(card.by);
            if (chosen === SENDER_TAKE_LIST && trigger !== undefined && !this.settingsValue.bots.a2a.includes(trigger.actor.id)) {
                const out = this.saveSettings({ bots: { ...this.settingsValue.bots, a2a: [...this.settingsValue.bots.a2a, trigger.actor.id] } }, () => true, this.d.presetOf ?? (() => undefined));
                if (!out.ok)
                    this.d.logger.warn('superagent: sender %s not put on the bot list: %s', trigger.actor.id, out.error);
            }
            const again = trigger === undefined ? { ok: false, code: 'unknownTrigger', error: 'the message is gone' } : this.reevaluate(card.by);
            return { ok: true, taken: true, ...(again.ok ? { queued: again.queued } : { note: again.error }) };
        }
        // Design tool-requests T4: a tool request is applied to the team's grants, not ticketed.
        if (card.source === 'tool') {
            this.decisions.decide(card.id, { ...decider, at, text: answer, ...choice, ...withFiles }, stored);
            const granted = grantAfterCommit();
            if (!granted.ok)
                return { ok: false, code: 'storage', retryable: true, error: `decision saved but attachment grant failed: ${granted.error}` };
            const applied = chosen.startsWith('批准') ? this.grantTool(card.by) : false;
            return { ok: true, granted: applied };
        }
        // Design outbound-requests O4: the decision sends, or not; the result reaches the ticket as a note.
        if (card.source === 'outbound') {
            // Refuse before consuming the decision: re-enabling the Source can then approve this same card.
            if (chosen === OUTBOUND_APPROVE && (!this.settingsValue.sources.a2a || this.settingsValue.paused))
                return reject({ ok: false, code: 'a2a-off', error: '团队来源已停用或暂停；原卡仍待批准，没有发出。' });
            this.decisions.decide(card.id, { ...decider, at, text: answer, ...choice, ...withFiles }, stored);
            const granted = grantAfterCommit();
            if (!granted.ok)
                return { ok: false, code: 'storage', retryable: true, error: `decision saved but attachment grant failed: ${granted.error}` };
            void this.outbound.decided(card.id, chosen === OUTBOUND_APPROVE, this.settingsValue.canvas ?? '', ticketId => this.store.tickets.get(ticketId)?.title).catch(error => this.d.logger.warn('superagent: approved outbound %s needs reconciliation: %s', card.id, String(error)));
            return { ok: true, approved: chosen === OUTBOUND_APPROVE };
        }
        // #971: a personal-assistant confirmation card stays strictly outside the team's ticket dispatch flow:
        // record the person's decision (pushing `decided` with `proposer_kind: 'assistant'` and `seat_id`) and
        // deliver the receipt directly back to the assistant session, never filing a router ticket request.
        if (card.source === 'assistant') {
            if (attached.length > 0)
                return reject({ ok: false, code: 'choice', error: 'assistant confirmation cards take no canvas files' });
            try {
                this.decisions.decide(card.id, { ...decider, at, text: answer, ...choice }, stored);
            }
            catch {
                return { ok: false, code: 'storage', error: 'decision could not be saved; retry to complete' };
            }
            const who = signer === undefined ? '本人/属主' : proxySignature(signer);
            const receiptText = `[确认卡回执] 卡 ${card.id} 已由${who}确认：\n问题：${card.question}\n${answer}`;
            let notified = false;
            try {
                const res = this.d.deliverToSession(card.by, receiptText);
                notified = typeof res === 'boolean' ? res : res.ok;
            }
            catch {
                notified = false;
            }
            const seatId = this.named.seatIdOf(card.by);
            return { ok: true, id: card.id, source: 'assistant', ...(seatId !== undefined ? { seat_id: seatId } : {}), notified };
        }
        const requestText = `[决策卡]（${card.source === 'router' ? '总工' : '观察者'}提出）${card.question}\n${answer}`;
        if (card.ticketId === undefined) {
            const error = workbenchRequestError(requestText.trim());
            if (error !== undefined)
                return reject({ ok: false, code: 'refused', error });
        }
        // #1265: refuse before consuming the decision, so the card stays open when the ticket cannot be unbound now.
        const unbindId = chosen === UNBIND_OPTION && offersUnbind(card) ? card.relatedTicketId : undefined;
        if (unbindId !== undefined) {
            const refused = this.unbindRefusal(unbindId);
            if (refused !== undefined)
                return reject(refused);
        }
        // Owner and Observer both claim the same generation before doing anything outside the book.
        if (card.observerBinding !== undefined && card.autoApproved === undefined && this.settingsValue.observerDecides?.armedAt !== undefined) {
            try {
                if (!this.decisions.reserveOwnerDecision(card, at, choice.option))
                    return reject(this.staleDecision(card.id));
            }
            catch {
                return reject({ ok: false, code: 'storage', error: 'owner decision could not be reserved' });
            }
        }
        if (card.ticketId !== undefined) {
            const committedCanvas = this.settingsValue.canvas ?? '';
            const committedTeamId = this.d.decisionTeamId ?? '';
            const out = this.attachAnswer(card.ticketId, answer, liveVersion, {
                meta: {
                    decisionAnswer: {
                        cardId: card.id,
                        ...(liveVersion !== undefined ? { questionVersion: liveVersion } : {}),
                        at,
                        ...(choice.option !== undefined ? { option: choice.option } : {}),
                        ...(attached.length > 0 ? { files: attached, canvas: committedCanvas, teamId: committedTeamId } : {}),
                    },
                },
                deferPass: true,
                ...(proxy !== undefined ? { proxy } : {}),
            });
            if (!out.ok)
                return reject(out);
            // Ticket answer is now durably committed: promote pending attachments to canvas (never roll back on later errors).
            const granted = grantAfterCommit();
            if (!granted.ok) {
                return { ok: false, code: 'storage', retryable: true, error: `answer committed on ticket but attachment grant could not be persisted; retry to complete: ${granted.error}` };
            }
            try {
                this.decisions.decide(card.id, { ...decider, at, text: answer, ...choice, triggerId: out.triggerId, ...withFiles }, stored);
            }
            catch {
                // Answer + canvas grants are already committed: keep attachments readable and let retry finalize the decision book.
                if (out.answered)
                    this.questionTick();
                this.pass();
                return { ok: false, code: 'storage', retryable: true, error: 'answer committed on ticket but decision book could not be saved; retry to complete' };
            }
            if (out.answered)
                this.questionTick();
            this.pass();
            return { ok: true, ticket_id: card.ticketId, trigger_id: out.triggerId };
        }
        const filed = this.request(unbindId === undefined ? requestText : `${requestText}\n（宿主已按此项摘掉工单 ${unbindId} 的执行绑定；本条只作知会，不要挂到该单上。）`, undefined, undefined, signer === undefined ? undefined : { ownerProxy: { name: signer } });
        if (!filed.ok)
            return reject({ ok: false, code: 'refused', error: filed.error });
        const granted = grantAfterCommit();
        if (!granted.ok)
            return { ok: false, code: 'storage', retryable: true, error: `request filed but attachment grant could not be persisted: ${granted.error}` };
        try {
            this.decisions.decide(card.id, { ...decider, at, text: answer, ...choice, triggerId: filed.triggerId, ...withFiles }, stored);
        }
        catch {
            return { ok: false, code: 'storage', retryable: true, error: 'request filed but decision book could not be saved; retry to complete' };
        }
        // #1265: unbind before the card notice goes out, so the notice does not call the old seat back to the ticket.
        const unbound = unbindId === undefined ? undefined : this.unbindBlocked({ ticketId: unbindId, reason: `决策卡 ${card.id} 选定「${UNBIND_OPTION}」`, actor: signer === undefined ? 'owner-decision' : `delegate:${signer}` });
        if (card.source === 'router' || card.source === 'observer') {
            const chosenLabel = chosen !== '' ? chosen : (answer.split('\n')[0] ?? answer).replace(/^决定：/, '').trim();
            this.notifyCardHolders(card, `card-notice:decided:${card.id}:${choice.option !== undefined ? String(choice.option) : 'text'}:${at}`, `[决策卡停手注] 卡 ${card.id} 已由${signer === undefined ? '属主决' : `${proxySignature(signer)}，决`}为「${chosenLabel}」，请按最新裁定核对当前工单，若与原预期不符或已决为不做请停止按 ${card.id} 执行，并用 a2a_ticket_read kind=card card_id=${card.id} 确认。`, at);
        }
        return { ok: true, trigger_id: filed.triggerId, thread: filed.thread, ...(unbound !== undefined ? { unbind: unbound } : {}) };
    }
    /**
     * #929 / #951 S1b: the owner withdraws a waiting decision card with an explicit reason.
     * Transitions the card to `withdrawn` (never granting tools/outbound/peer-channel permissions), atomically clears
     * same-generation ticket attention and writes a deterministic owner withdrawal note for delivery to the ticket holder,
     * releases withdraw reservations when ticket persistence fails before commit, never reports success when either ticket
     * or decision persistence fails, and supports idempotent retry recovery bound to the exact `(cardId, questionVersion)`.
     */
    withdrawCard(card, reason, expectedQuestionVersion, resumedReservation = false, proxy) {
        const why = typeof reason === 'string' ? reason.trim() : '';
        if (why === '' || why.length > DECISION_WITHDRAW_REASON_MAX) {
            return { ok: false, code: 'reason', error: `reason is required, at most ${String(DECISION_WITHDRAW_REASON_MAX)} characters` };
        }
        const version = this.questionVersionOfCard(card);
        if (expectedQuestionVersion !== undefined && expectedQuestionVersion !== version) {
            return { ok: false, code: 'stale', error: 'question generation changed; re-read the card before withdrawing' };
        }
        const at = this.now();
        const { title: _title, ...stored } = card;
        // #1248: a delegate's withdrawal has the owner's effect and is recorded, and read, as the delegate's.
        const signer = proxy === undefined ? undefined : proxyName(proxy);
        const withdrawer = withdrawerOf(signer);
        let reservedGeneration = resumedReservation ? card.ownerDecisionAttempt?.generation : undefined;
        if (!resumedReservation && card.observerBinding !== undefined && card.autoApproved === undefined && this.settingsValue.observerDecides?.armedAt !== undefined) {
            try {
                if (!this.decisions.reserveOwnerDecision(card, at, undefined, 'withdraw', why))
                    return this.staleDecision(card.id);
                reservedGeneration = card.observerBinding.generation;
            }
            catch {
                return { ok: false, code: 'storage', error: 'owner decision could not be reserved' };
            }
        }
        const releaseReservation = () => {
            if (reservedGeneration === undefined)
                return;
            try {
                this.decisions.releaseOwnerWithdrawReservation(card.id, reservedGeneration);
            }
            catch (error) {
                this.d.logger.warn('superagent: failed to release withdraw reservation on %s (retriable via withdraw): %s', card.id, String(error));
            }
        };
        if (card.source === 'outbound') {
            try {
                this.decisions.ownerWithdraw(card.id, { at, reason: why, ...withdrawer }, stored);
            }
            catch {
                releaseReservation();
                return { ok: false, code: 'storage', error: 'decision withdrawal could not be saved; retry to complete' };
            }
            void this.outbound.decided(card.id, false, this.settingsValue.canvas ?? '', ticketId => this.store.tickets.get(ticketId)?.title).catch(error => this.d.logger.warn('superagent: withdrawn outbound %s cleanup failed: %s', card.id, String(error)));
            return { ok: true, id: card.id, state: 'withdrawn', reason: why, at };
        }
        if (card.ticketId !== undefined) {
            const ticket = this.store.tickets.get(card.ticketId);
            const noticeTag = `[${signer === undefined ? '属主撤卡' : `代理撤卡·${signer}`} ${card.id}${version !== undefined ? `@${version}` : ''}]`;
            const noticeId = this.withdrawNoticeId(card.id, version);
            const noticeText = `${noticeTag} ${signer === undefined ? '' : `代理（${signer}）代属主`}已撤回问题卡 ${card.id}（原因：${why}）`;
            let cleared = false;
            let deliverTarget;
            if (ticket !== undefined && ticket.ended === undefined) {
                try {
                    this.store.atomic(() => {
                        const live = this.store.tickets.get(card.ticketId);
                        if (live === undefined || live.ended !== undefined)
                            return;
                        const sameQuestion = version !== undefined && live.attention?.id === version;
                        const alreadyNoted = live.inputs.some(input => input.id === noticeId);
                        if (sameQuestion)
                            cleared = this.consumeAnsweredQuestion(live, version);
                        if (!alreadyNoted && (sameQuestion || (version === undefined && live.attention === undefined))) {
                            // Add the withdrawal note, authored by whoever withdrew, directly to inputs AND undelivered so blocked/parked holders actually
                            // receive it via executor.deliver (upstream engine.note holds automatic notes while waitsForPerson is true).
                            const stamped = authoredNote({ id: noticeId, kind: 'note', text: noticeText, at }, withdrawer.by);
                            live.inputs.push(signer === undefined ? stamped : Object.assign(stamped, { delegate: signer }));
                            live.undelivered.push(noticeId);
                            live.updatedAt = at;
                            this.store.tickets.save(live);
                            const running = live.assignments.find(a => a.state === 'running');
                            if (running !== undefined)
                                deliverTarget = { ticketId: live.id, assignmentId: running.id };
                        }
                    });
                }
                catch (error) {
                    releaseReservation();
                    this.d.logger.warn('superagent: withdrawn ticket card %s ticket update failed: %s', card.id, String(error));
                    return { ok: false, code: 'storage', ...(version !== undefined ? { questionVersion: version, retry_hint: `--question-version ${version}` } : {}), error: 'ticket withdrawal state could not be saved; retry to complete' };
                }
            }
            const deliverNotice = () => {
                if (deliverTarget === undefined)
                    return;
                const fresh = this.store.tickets.get(deliverTarget.ticketId);
                const assignment = fresh?.assignments.find(a => a.id === deliverTarget.assignmentId && a.state === 'running');
                if (fresh !== undefined && fresh.ended === undefined && assignment !== undefined)
                    this.executor.deliver(fresh, assignment);
            };
            try {
                this.decisions.ownerWithdraw(card.id, { at, reason: why, ...withdrawer, ...(version !== undefined ? { questionVersion: version } : {}) }, stored);
            }
            catch (error) {
                this.d.logger.warn('superagent: withdrawn ticket card %s decision save failed: %s', card.id, String(error));
                deliverNotice();
                if (cleared)
                    this.questionTick();
                this.pass();
                return { ok: false, code: 'storage', ...(version !== undefined ? { questionVersion: version, retry_hint: `--question-version ${version}` } : {}), error: 'decision withdrawal could not be saved; retry to complete' };
            }
            deliverNotice();
            if (cleared)
                this.questionTick();
            this.pass();
            return { ok: true, id: card.id, state: 'withdrawn', ticket_id: card.ticketId, ...(version !== undefined ? { questionVersion: version } : {}), reason: why, at };
        }
        try {
            this.decisions.ownerWithdraw(card.id, { at, reason: why, ...withdrawer, ...(version !== undefined ? { questionVersion: version } : {}) }, stored);
        }
        catch {
            releaseReservation();
            return { ok: false, code: 'storage', error: 'decision withdrawal could not be saved; retry to complete' };
        }
        if (card.source === 'router' || card.source === 'observer') {
            this.notifyCardHolders(card, `card-notice:withdrawn:${card.id}`, `[决策卡停手注] 卡 ${card.id} ${signer === undefined ? '已被属主撤回' : `已由代理（${signer}）代属主撤回`}（原因：${why}），停止按 ${card.id} 执行。`, at);
        }
        else if (card.source === 'assistant') {
            const who = signer === undefined ? '本人/属主' : `代理（${signer}）`;
            try {
                void this.d.deliverToSession(card.by, `[确认卡已撤回] 卡 ${card.id} 已由${who}撤回（原因：${why}）。原确认请求已取消，不要继续执行。`);
            }
            catch { /* best-effort notice */ }
        }
        return { ok: true, id: card.id, state: 'withdrawn', reason: why, at };
    }
    /**
     * #934: a card that is no longer waiting, and where it went: its decision (when, by whom, its first line), or the stage of
     * the ticket it was asked on. Nothing changes; the answer only tells the decider what to look at instead.
     */
    staleDecision(id) {
        const known = this.decisions.get(id);
        const ticketId = known?.ticketId ?? known?.outbound?.ticketId ?? known?.orphanStop?.ticketId;
        let now;
        let where = 'this host has no record of it';
        if (known?.supersededBy !== undefined) {
            now = { state: 'superseded', supersededBy: { cardId: known.supersededBy.cardId, at: known.supersededBy.at, by: known.supersededBy.by, ...(known.supersededBy.reason !== undefined ? { reason: known.supersededBy.reason } : {}) } };
            where = `it was superseded at ${known.supersededBy.at} by ${known.supersededBy.cardId}`;
        }
        else if (known?.withdrawn !== undefined) {
            const withdrawn = known.withdrawn;
            const who = withdrawn.by === 'delegate' ? `the owner's delegate ${withdrawn.delegate}` : withdrawn.by;
            now = { state: 'withdrawn', withdrawn };
            where = `it was withdrawn at ${withdrawn.at} by ${who}: ${withdrawn.reason}`;
        }
        else if (known?.decided !== undefined) {
            // #938 review B1: a credential card the host closed on its timeout carries autoAck and no decided.by. The autoAck record
            // stays when the owner decides again, so the host is named only while the decision is still that auto-ack itself (same
            // time, the host's fixed text); a later owner decision, even in the same millisecond, stays the owner's.
            const hostAck = hostAcknowledged(known);
            const by = known.decided.by ?? (hostAck ? 'host' : 'owner');
            const first = known.decided.text.split('\n')[0] ?? '';
            now = { decided: { at: known.decided.at, by, ...(known.decided.delegate !== undefined ? { delegate: known.decided.delegate } : {}), text: first } };
            where = `it was decided at ${known.decided.at}${by === 'owner' ? '' : known.decided.delegate !== undefined ? ` by the owner's delegate ${known.decided.delegate}` : ` by the ${by}`}: ${first}`;
        }
        else if (known?.ownerDecisionAttempt !== undefined) {
            where = 'the Owner decision is in progress or needs reconciliation';
        }
        else if (ticketId !== undefined) {
            const ticket = this.store.tickets.get(ticketId);
            if (ticket?.attention !== undefined && ticket.ended === undefined && ticketCardId(ticket.id, ticket.attention.question) === id && this.questionGate.held(ticket.id)) {
                return { ok: false, code: 'observer-held', error: 'that question is still open with the observer; answer the ticket explicitly to decide now', now: { ticket: { id: ticketId, stage: this.ticket(ticketId)?.stage ?? null } } };
            }
            const stage = ticket === undefined ? { stage: 'gone' } : ticket.ended !== undefined ? { stage: 'ended', outcome: ticket.ended.outcome } : { stage: this.ticket(ticketId)?.stage ?? null };
            now = { ticket: { id: ticketId, ...stage } };
            where = ticket === undefined ? `its ticket ${ticketId} is no longer on this host` : ticket.ended !== undefined ? `its ticket ${ticketId} ended (${String(ticket.ended.outcome)})` : `its ticket ${ticketId} moved on: the question it asked is no longer open`;
        }
        return { ok: false, code: 'stale', error: `that decision is no longer waiting: ${where}`, ...(now !== undefined ? { now } : {}) };
    }
    /** Recent inferred candidates and what became of them, for improving the rules (design D13). */
    recentDecisions(limit = 40) {
        const rows = [];
        for (const thread of this.store.threads.list()) {
            for (const decision of this.store.decisions.byThread(thread.key)) {
                const text = (decision.triggerIds ?? []).map(id => this.store.triggers.get(id)?.text ?? '').join('\n');
                rows.push({ at: decision.at, kind: decision.kind, ...(decision.ticketId !== undefined ? { ticket_id: decision.ticketId } : {}), audit: decision.audit ?? null, reason: decision.reason, text: clip(text, 600) });
            }
        }
        return rows.sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
    }
    /** Forward a member's rule change to the team host it serves. */
    async forwardRules(member, op, body) {
        const serves = this.settingsValue.serves;
        if (serves === undefined || !serves.members.includes(member) || this.d.signedPost === undefined || this.d.handleOf === undefined)
            return { ok: false, code: 'not-member', error: 'this session serves no team' };
        try {
            return await this.d.signedPost(serves.url, '/a2a/superagent-team', { op, member: this.d.handleOf(member), report: body });
        }
        catch (error) {
            return { ok: false, code: 'unreachable', error: String(error).slice(0, 200) };
        }
    }
    /** The repositories the team's members work in, each with its members (settings `repos`). */
    teamRepos() {
        const out = new Map();
        // Only members the canvas still has: a repository named for a member that left is kept for its return, not used.
        const pool = new Set(this.pool());
        for (const [member, repo] of Object.entries(this.settingsValue.repos))
            if (pool.has(member))
                out.set(repo, [...(out.get(repo) ?? []), member]);
        return out;
    }
    /**
     * Design v5 R3/R4: why a member may not be added to a canvas, if it may not. The team's canvas takes no CLI handle (a
     * handle is a requester, not a worker), no session that serves another team host, and only local sessions on the member
     * preset; any other canvas takes no session that holds a role in this team.
     */
    canvasMemberRefusal(canvas, member, presetOf = () => undefined) {
        // v5 acceptance F1: with no canvas bound there is no team canvas to protect — an upgraded team's stored router must be
        // able to join the canvas that becomes the team; binding checks one role per session then.
        if (!this.teamBound())
            return undefined;
        const local = member.includes('/') ? this.d.localSessionOf?.(member.replace(/@[0-9a-f]{8}$/, '')) : member;
        if (canvas === this.settingsValue.canvas) {
            // R4 as revised by the pi platform (P1): only a Pi seat deposited here joins a team canvas; any other CLI handle is a requester.
            if (CLI_HANDLE_RE.test(member)) {
                const seat = this.d.piSeat?.(member);
                if (seat?.ok === true)
                    return undefined;
                return `[superagent-team-canvas] ${canvas} is the superagent team's canvas: a CLI handle is a requester, not a member — it sends requests to the team's address instead${seat !== undefined ? ` (${seat.error})` : ''}`;
            }
            if (local === undefined && this.d.relayedMember?.(member) === true)
                return relayedMemberRefusal(member);
            if (local === undefined || local === this.settingsValue.router)
                return undefined;
            if (this.settingsValue.serves?.members.includes(local) === true)
                return `[superagent-team-canvas] ${local} serves another team host: a session has one team role`;
            return presetRefusal(undefined, [local], presetOf);
        }
        if (local !== undefined && this.roleOf(local) !== undefined)
            return `[superagent-team-canvas] ${local} is the superagent team's ${this.roleOf(local)}: a team session sits in no other canvas`;
        return undefined;
    }
    /** One session's model pick, by role. */
    modelPickFor(session) {
        const { models } = this.settingsValue;
        if (models === undefined)
            return undefined;
        if (session === this.settingsValue.router)
            return models.router;
        if (this.settings.members.includes(session))
            return models.member;
        return undefined;
    }
    /** The last model selection per session, for the team page (review of #566). */
    modelResults = new Map();
    /** #1019: flush any pending workbench replies queued for one newly loaded local session. */
    flushWorkbenchRepliesFor(session) {
        if (this.store.loadError !== undefined || this.settingsValue.paused)
            return;
        for (const row of this.store.messages.where(r => r.status === 'pending' && r.message.channel.source === 'workbench')) {
            if (this.sending.has(row.message.id))
                continue;
            if (this.workbenchProposerOf(row.message)?.target === session)
                this.deliverWorkbenchProposerReply(row);
        }
    }
    /** #1019: catch up a just-loaded local team session (model choice and any queued replies waiting for it). */
    onSessionLoaded(session) {
        this.applyModelFor(session);
    }
    /** Put one local team session's model choice through (owner 2026-11-10): what a just-loaded session catches up with. */
    applyModelFor(session) {
        try {
            this.flushWorkbenchRepliesFor(session);
            const pick = this.modelPickFor(session);
            if (pick === undefined)
                return;
            const select = this.d.selectModel;
            if (select === undefined)
                return;
            // The outcome is kept for the team page (review of #566: the host log does not reach the operator, so a silent miss looked like success).
            const at = this.now(), model = `${pick.provider}/${pick.model}${pick.reasoningEffort !== undefined ? ` (${pick.reasoningEffort})` : ''}`;
            void select(session, pick).then(ok => { SuperagentHost.touch(this.modelResults, session, { model, at, ok: ok === true, ...(ok === true ? {} : { error: 'session not loaded, or the model service refused it' }) }); if (ok !== true)
                this.d.logger.warn('superagent: the team model was not selected for %s', session); }, error => { SuperagentHost.touch(this.modelResults, session, { model, at, ok: false, error: String(error).slice(0, 300) }); this.d.logger.warn('superagent: the team model was not selected for %s: %s', session, String(error)); });
        }
        catch (error) {
            this.d.logger.warn('superagent: applying the team model failed: %s', String(error));
        }
    }
    /** Put the team's model choices on its local sessions (owner 2026-11-10): unset leaves a session alone; a failure is logged, never blocks. Never throws: start() may call this while the plugin's apply() still runs. */
    applyModels() {
        try {
            if (this.settingsValue.models === undefined)
                return;
            const router = this.settingsValue.router;
            if (router !== undefined)
                this.applyModelFor(router);
            for (const member of this.settings.members)
                this.applyModelFor(member);
        }
        catch (error) {
            this.d.logger.warn('superagent: applying the team models failed: %s', String(error));
        }
    }
    /**
     * Design v5: the bound canvas changed (a member added, removed, suspended, or the canvas gone). The pool is read from
     * the canvas, so a new member is simply free; a member that left while it ran a ticket loses that Assignment — the
     * ticket gets a new one on another member (owner ruling Q2: stop and requeue), and the member is told to stop.
     */
    poolChanged() {
        this.syncPeerBindings();
        // v5 acceptance F3: with no canvas bound (or the bound one gone) the pool reads empty; that is not the owner taking
        // members away — running work stays where it is until a canvas is bound again.
        if (!this.teamBound()) {
            try {
                this.d.onRolesChanged?.();
            }
            catch (error) {
                this.d.logger.warn('superagent: role change not applied: %s', String(error));
            }
            return;
        }
        const pool = new Set(this.pool());
        // Named dispatch N4: a dispatch-named ticket whose seat left asks the requester, not the router.
        const orphaned = this.named.seatsLeft(this.executor.membersLeft(pool));
        const router = this.settingsValue.router;
        if (orphaned.length > 0 && router !== undefined)
            this.d.deliverToSession(router, `[superagent] the member named for ${orphaned.map(id => `ticket ${id}`).join(', ')} has left the team. Choose another with superagent_assign (ticket_id, member).\n${this.memberListLine()}`);
        for (const binding of this.executor.list()) {
            if (pool.has(binding.member))
                continue;
            this.executor.removing(binding.member);
            const ticket = this.store.tickets.get(binding.ticketId);
            const assignment = ticket?.assignments.find(a => a.id === binding.assignmentId);
            // Review of #441: a member that already reported ready leaves a result the ticket ends on (its followed threads
            // closing); moving it would redo finished work — the member is only let go.
            if (ticket !== undefined && assignment !== undefined && assignment.report?.state === 'ready') {
                this.executor.stop(ticket, assignment, 'removed from the team');
                continue;
            }
            try {
                this.engine.deliveryFailed(binding.ticketId, binding.assignmentId, 'member removed from the team');
                this.engine.retryTicket(binding.ticketId);
            }
            catch (error) {
                // Review of #441: whatever the engine says, the removed member is let go (a binding must not outlive membership).
                this.d.logger.warn('superagent: ticket %s not moved off a removed member: %s', binding.ticketId, String(error));
                if (ticket !== undefined && assignment !== undefined && this.executor.bindingOf(binding.member) !== undefined)
                    this.executor.stop(ticket, assignment, 'removed from the team');
            }
        }
        try {
            this.d.onRolesChanged?.();
        }
        catch (error) {
            this.d.logger.warn('superagent: role change not applied: %s', String(error));
        }
        this.applyModels();
        this.executor.launch();
        this.pass();
    }
    /** Owner control: serve a team host (its key pinned from a linked peer's signed card) with these local sessions. */
    serveTeam(team, members, sessionValid, presetOf = () => undefined) {
        if (team === undefined) {
            const { serves: _gone, ...rest } = this.settingsValue;
            this.writeSettings(rest);
            return { ok: true };
        }
        const bad = members.find(m => !sessionValid(m) || m === this.settingsValue.router || this.settings.members.includes(m));
        if (bad !== undefined)
            return { ok: false, error: `${bad} must be a joined local session that is neither this team's router nor its member` };
        const wrongPreset = presetRefusal(undefined, members, presetOf, true);
        if (wrongPreset !== undefined)
            return { ok: false, error: wrongPreset };
        this.writeSettings({ ...this.settingsValue, serves: { url: team.url, key: team.key, members: [...new Set(members)], ...(team.canvas !== undefined ? { team: team.canvas } : {}) } });
        return { ok: true };
    }
    writeSettings(next) {
        mkdirSync(dirname(this.settingsPath), { recursive: true });
        const temporary = `${this.settingsPath}.tmp-${randomUUID()}`;
        // The pool is the canvas's (design v5): never stored.
        const stored = { ...next, members: [], remoteMembers: [] };
        try {
            writeFileSync(temporary, JSON.stringify(stored), { mode: 0o600, flag: 'wx' });
            renameSync(temporary, this.settingsPath);
        }
        finally {
            rmSync(temporary, { force: true });
        }
        this.settingsValue = stored;
        this.syncPeerBindings();
        try {
            this.d.onRolesChanged?.();
        }
        catch (error) {
            this.d.logger.warn('superagent: role change not applied: %s', String(error));
        }
    }
    /**
     * A member's report (upstream orchestrator_report) on the ticket bound to it. The router hears it in its own session,
     * so it can hand a ready result or a question to the person (superagent_reply).
     */
    report(member, { decision, deliverable, deliveryEvidence, ...report }, ticketId, pullRequest, run) {
        const input = deliverable === undefined ? undefined : parseDeliverable(deliverable);
        if (deliverable !== undefined && (report.state !== 'ready' || input === undefined))
            return { ok: false, code: 'deliverable', error: 'deliverable requires ready and {result,to} for a usable final result' };
        if (deliveryEvidence !== undefined) {
            const SHA_RE = /^[0-9a-f]{7,40}$/i;
            if (report.state !== 'ready')
                return { ok: false, code: 'delivery-evidence', error: 'delivery_evidence is only accepted with state=ready' };
            if (typeof deliveryEvidence.head !== 'string' || !SHA_RE.test(deliveryEvidence.head.trim())
                || typeof deliveryEvidence.base !== 'string' || deliveryEvidence.base.trim() === ''
                || typeof deliveryEvidence.tree !== 'string' || !SHA_RE.test(deliveryEvidence.tree.trim())
                || typeof deliveryEvidence.verdict !== 'string' || deliveryEvidence.verdict.trim() === '') {
                return { ok: false, code: 'delivery-evidence', error: 'delivery_evidence requires valid head SHA, base, tree SHA, and verdict' };
            }
        }
        let binding;
        let restartClaim;
        if (run !== undefined) {
            const checked = this.executor.checkRun(member, ticketId, run);
            if (!checked.ok) {
                if (!checked.stale && checked.reason === 'restart-pending') {
                    restartClaim = this.executor.restartPendingFor(member, checked.ticketId);
                    if (restartClaim === undefined) {
                        return { ok: true, stale: true, reconciled: true, ticketId: checked.ticketId, stage: undefined };
                    }
                }
                else {
                    return { ok: true, stale: true, reconciled: true, ticketId: ticketId ?? checked.consumed?.ticketId ?? '', stage: undefined };
                }
            }
            else {
                binding = checked.binding;
            }
        }
        else if (ticketId !== undefined) {
            binding = this.executor.bindingFor(member, ticketId);
            if (binding === undefined) {
                restartClaim = this.executor.restartPendingFor(member, ticketId);
                if (restartClaim === undefined)
                    return this.notYours(member, ticketId);
                if (this.executor.requiresRunAttribution(member, restartClaim.ticket.id)) {
                    return { ok: true, stale: true, reconciled: true, ticketId: restartClaim.ticket.id, stage: undefined };
                }
            }
            else if (this.executor.isRunConsumed(runOf(binding)) !== undefined || this.executor.requiresRunAttribution(member, binding.ticketId)) {
                return { ok: true, stale: true, reconciled: true, ticketId: binding.ticketId, stage: undefined };
            }
        }
        else {
            const active = this.executor.bindingOf(member);
            if (active !== undefined) {
                if (this.executor.isRunConsumed(runOf(active)) !== undefined || this.executor.requiresRunAttribution(member, active.ticketId)) {
                    return { ok: true, stale: true, reconciled: true, ticketId: active.ticketId, stage: undefined };
                }
                binding = active;
            }
            else if (this.executor.requiresRunAttribution(member)) {
                // #965 T08: once run attribution is required for this member, unattributed reports must reconcile-only
                // instead of falling back to soleParkedOf().
                return { ok: true, stale: true, reconciled: true, ticketId: '', stage: undefined };
            }
            else {
                // #1051: no run context and attribution not required — allow sole parked fallback after restart.
                binding = this.executor.soleParkedOf(member);
                if (binding === undefined) {
                    restartClaim = this.executor.restartPendingFor(member);
                    if (restartClaim === undefined)
                        return { ok: false, code: 'not-assigned', error: 'no ticket is assigned to this session' };
                }
                else if (this.executor.isRunConsumed(runOf(binding)) !== undefined || this.executor.requiresRunAttribution(member, binding.ticketId)) {
                    return { ok: true, stale: true, reconciled: true, ticketId: binding.ticketId, stage: undefined };
                }
            }
        }
        if (restartClaim !== undefined) {
            if (this.executor.hasPendingReconcile() || this.settingsValue.paused || this.named.held(restartClaim.ticket.id) || this.splitHeld(restartClaim.ticket.id)) {
                return {
                    ok: false,
                    code: 'restart-pending',
                    ticketId: restartClaim.ticket.id,
                    error: `ticket ${restartClaim.ticket.id} is held for post-restart reconciliation or pause and cannot accept a report yet. Read its current state via a2a_ticket_read (ticket_id=${restartClaim.ticket.id}) and report again once it resumes.`,
                };
            }
        }
        const targetTicketId = binding !== undefined ? binding.ticketId : restartClaim.ticket.id;
        const targetAssignmentId = binding !== undefined ? binding.assignmentId : restartClaim.assignment.id;
        const current = this.store.tickets.get(targetTicketId);
        if (report.state === 'dropped' && current !== undefined && agentLedEnd(current, targetAssignmentId)) {
            return { ok: false, code: 'agent-cannot-end', error: 'an agent\'s message cannot end this ticket: only a person (or the owner\'s stop) can. Keep working within the scope, or report blocked with a question for the person.' };
        }
        // #1125 S2: do not let a member report ready on a ticket with an unread decision card stop-hand notice
        // (superseded, decided, withdrawn, or corrected) until it reads the card via a2a_ticket_read kind=card.
        if (report.state === 'ready') {
            const pendingNotice = this.pendingCardNoticeForTicket(member, targetTicketId);
            if (pendingNotice !== undefined) {
                return {
                    ok: false,
                    code: 'card-notice-unread',
                    ticketId: targetTicketId,
                    cardId: pendingNotice.cardId,
                    notice: pendingNotice.notice,
                    error: `ticket ${targetTicketId} has an unacknowledged decision card stop-hand notice (${pendingNotice.cardId}): ${pendingNotice.notice} Inspect it via a2a_ticket_read kind=card card_id=${pendingNotice.cardId} first, or report dropped/blocked/failed.`,
                };
            }
        }
        const parsedPull = pullRequest !== undefined ? parsePullRequest(pullRequest) : undefined;
        if (pullRequest !== undefined) {
            const refused = this.followPullRequest(targetTicketId, pullRequest);
            if (refused !== undefined)
                return refused;
        }
        let rollbackRestartClaim;
        if (binding === undefined) {
            try {
                const claimed = this.executor.claimPendingForRestart(restartClaim.ticket, restartClaim.assignment, member);
                binding = claimed.binding;
                rollbackRestartClaim = claimed.rollback;
            }
            catch (error) {
                return { ok: false, code: 'refused', error: error instanceof Error ? error.message : String(error) };
            }
        }
        const resolvedBinding = binding;
        let intent;
        if (input !== undefined) {
            try {
                this.recoverDeliveries();
                intent = this.deliverables.prepare(this.deliveryMetadata(resolvedBinding.ticketId, resolvedBinding.assignmentId, member, input));
            }
            catch (error) {
                rollbackRestartClaim?.();
                // #1542: a full ledger is not a broken one: say what fills it and who settles each part of it.
                if (error instanceof DeliveryLedgerFull)
                    return { ok: false, code: 'deliverable-storage', error: this.fullLedgerText() };
                return { ok: false, code: 'deliverable-storage', error: 'delivery ledger unavailable; report not accepted' };
            }
        }
        let ticket;
        try {
            ticket = this.store.atomic(() => {
                if (restartClaim !== undefined)
                    this.engine.assignmentStarted(resolvedBinding.ticketId, resolvedBinding.assignmentId);
                const accepted = this.engine.report(resolvedBinding.ticketId, report);
                if (intent !== undefined) {
                    // Existing TicketInput kind, no upstream/schema change. This witness commits with the accepted report.
                    accepted.inputs.push(authoredNote({ id: 'deliverable-intent:' + intent, kind: 'note', text: 'Accepted final-delivery declaration', at: this.now() }, 'host'));
                    this.store.tickets.save(accepted);
                }
                return accepted;
            });
        }
        catch (error) {
            rollbackRestartClaim?.();
            if (intent !== undefined) {
                try {
                    this.deliverables.discard(intent);
                }
                catch { /* unmatched intent is never a row */ }
            }
            return { ok: false, code: 'refused', error: error instanceof Error ? error.message : String(error) };
        }
        if (report.state === 'ready' || parsedPull !== undefined || deliveryEvidence !== undefined) {
            const assigned = ticket.assignments.find(a => a.id === binding.assignmentId);
            const ghPrefix = `${GITHUB_SOURCE}:`;
            const ownedFollow = (ticket.follows ?? []).find(f => !f.closed && f.own === true && f.thread.startsWith(ghPrefix));
            const activePullId = parsedPull?.id ?? (ownedFollow !== undefined ? ownedFollow.thread.slice(ghPrefix.length) : undefined);
            const originTrigger = this.store.triggers.get(ticket.origin.triggerId);
            this.executor.recordRunDeliveryWitness({
                ticketId: binding.ticketId,
                assignmentId: binding.assignmentId,
                run: runOf(binding),
                member,
                reportAt: assigned?.report?.at ?? this.now(),
                reportState: report.state,
                summary: report.summary,
                originTriggerId: ticket.origin.triggerId,
                originSource: originTrigger?.source ?? ticket.mandate.actor.source,
                mandateActor: `${ticket.mandate.actor.source}:${ticket.mandate.actor.id}`,
                ...(activePullId !== undefined ? { pullId: activePullId } : {}),
                ...(typeof deliveryEvidence?.head === 'string' && deliveryEvidence.head.trim() !== '' ? { head: deliveryEvidence.head.trim() } : {}),
                ...(typeof deliveryEvidence?.base === 'string' && deliveryEvidence.base.trim() !== '' ? { base: deliveryEvidence.base.trim() } : {}),
                ...(typeof deliveryEvidence?.tree === 'string' && deliveryEvidence.tree.trim() !== '' ? { tree: deliveryEvidence.tree.trim() } : {}),
                ...(typeof deliveryEvidence?.verdict === 'string' && deliveryEvidence.verdict.trim() !== '' ? { verdict: deliveryEvidence.verdict.trim() } : {}),
            });
        }
        let delivery, deliveryUnconfirmed = false, deliveryPending = false;
        if (intent !== undefined) {
            try {
                const finalId = this.deliveryRoot(ticket.id);
                const finalTicket = this.store.tickets.get(finalId);
                if (finalId !== ticket.id && finalTicket?.ended?.outcome !== 'completed' && finalTicket?.ended?.outcome !== 'merged')
                    deliveryPending = true;
                else {
                    this.recoverDeliveries();
                    delivery = this.deliverables.forTicket(ticket.id)[0];
                    if (!delivery || this.deliverables.hasPendingTicket(ticket.id))
                        deliveryUnconfirmed = true;
                }
            }
            catch {
                deliveryUnconfirmed = true;
            } // retained intent reconciles against the real accepted report after restart
        }
        const stage = ticket.ended ? { stage: 'ended', outcome: ticket.ended.outcome } : ticketStage(ticket);
        if (decision !== undefined && typeof report.question === 'string') {
            const nextCardId = ticketCardId(ticket.id, report.question);
            const prevCard = this.decisions.get(nextCardId);
            const prevVersion = prevCard?.observerBinding?.target.kind === 'ticket-answer' ? prevCard.observerBinding.target.questionVersion : undefined;
            const prevWithdrawn = prevCard !== undefined && prevVersion !== undefined && prevVersion !== ticket.attention?.id
                ? this.findPersistedWithdrawal(ticket, nextCardId, prevVersion)
                : undefined;
            this.decisions.forTicket({
                ticketId: ticket.id,
                by: member,
                question: report.question,
                questionVersion: ticket.attention?.id,
                newQuestion: current?.attention?.id !== ticket.attention?.id,
                ...(prevWithdrawn !== undefined ? { archivePreviousWithdrawn: { at: prevWithdrawn.at, reason: prevWithdrawn.reason, ...withdrawerOf(prevWithdrawn.delegate), questionVersion: prevVersion } } : {}),
                spec: { level: decision.level, options: decision.options, recommended: decision.recommended, ...(decision.inputs !== undefined ? { inputs: decision.inputs } : {}) },
                at: this.now(),
                ...(decision.files !== undefined ? { files: decision.files } : {}),
            });
        }
        // R7b: a new question for a person goes to the observer first; the person path waits while it holds it.
        const asks = typeof report.question === 'string' && report.question.trim() !== '' && ticket.attention !== undefined && ticket.ended === undefined;
        const route = asks ? this.questionGate.ask(ticket.id, member, ticket.title, ticket.attention.question, Date.parse(this.now())) : 'person';
        this.relayReport(ticket.id, report.state, report.summary, route === 'observer');
        this.pass();
        return { ok: true, ticketId: ticket.id, stage, ...(delivery !== undefined ? { deliverable: delivery } : {}), ...(deliveryUnconfirmed ? { deliveryUnconfirmed: true } : {}), ...(deliveryPending ? { deliveryPending: true } : {}) };
    }
    /** Existing router result permission, narrowed further for the approved split integration action. */
    integrateDeliveryResult(session, root, value, text) {
        const refuse = (code, error) => ({ ok: false, code, error });
        if (session !== this.routerSession || this.isObserver(session))
            return refuse('not-router', 'only the current team router may integrate');
        const input = parseDeliverable(value);
        if (!input || typeof text !== 'string' || text.trim() === '' || text.length > 12000)
            return refuse('deliverable', 'integration needs result, recipient and reply text');
        try {
            this.recoverDeliveries();
            const parent = this.successfulDeliverySplit(root);
            if (!parent)
                return refuse('split', 'only a successful completed split root in this team can be integrated');
            const old = this.deliverables.integration(root);
            if (old) {
                if (old.input.result !== input.result || old.input.to !== input.to || old.text !== text)
                    return refuse('integration-locked', 'first integration is locked; a different declaration cannot replace it');
                if (!this.acceptedIntegration(old))
                    return refuse('integration-stale', 'integration witness no longer matches the split');
                return { ok: true, duplicate: true, ...this.integrationAnswer(old) };
            }
            if (this.deliveryResultSettled(parent))
                return refuse('settled', 'the formal result is settled or its settlement cannot be read');
            const declarations = this.acceptedDeliveryGroup(root);
            if (!declarations || !this.deliverables.conflicts().some(c => c.deliverableId === root))
                return refuse('delivery-conflict', 'a current accepted conflicting declaration group is required');
            const children = [...this.splits.children(root)];
            const integration = this.deliverables.prepareIntegration({ root, children, declarations, by: session, at: this.now(), input, text, splitVersion: this.deliverySplitVersion(root) });
            try {
                this.store.atomic(() => {
                    // No async boundary: live router/settlement/group are checked again at the repository commit boundary.
                    if (session !== this.routerSession || this.deliveryResultSettled(parent) || JSON.stringify(this.acceptedDeliveryGroup(root)) !== JSON.stringify(declarations) || this.deliverySplitVersion(root) !== integration.splitVersion)
                        throw Error('integration precondition changed');
                    const reply = this.engine.reply({ purpose: 'result', ticketId: root, text });
                    const ticket = this.store.tickets.get(root);
                    ticket.inputs.push(authoredNote({ id: 'deliverable-integration:' + integration.intentId, kind: 'note', at: integration.at,
                        text: JSON.stringify({ version: 1, integration, replyId: reply.id }) }, 'host'));
                    this.store.tickets.save(ticket);
                });
            }
            catch (error) {
                try {
                    this.deliverables.discardIntegration(integration.intentId);
                }
                catch { /* no matching witness: recovery discards it */ }
                return refuse('integration-refused', error instanceof Error ? error.message : String(error));
            }
            try {
                this.recoverDeliveries();
            }
            catch {
                return { ok: true, integrationPending: true, code: 'storage', error: 'accepted integration witness retained; projection unconfirmed' };
            }
            const kept = this.deliverables.integration(root);
            return { ok: true, ...this.integrationAnswer(kept) };
        }
        catch (error) {
            return refuse('integration-unavailable', error instanceof Error ? error.message : String(error));
        }
    }
    /** What the router is told of its integration: the root's row, or why there is none yet. */
    integrationAnswer(i) {
        const row = this.deliverables.forTicket(i.root)[0];
        // Parts of several members have no row before R5, also once their record is projected after the result went out (#1550).
        const attribution = new Set(i.declarations.map(p => p.memberSession)).size > 1 || i.projected !== true;
        return { integrationPending: attribution || !this.integrationDelivered(i), ...(row ? { deliverable: row } : { code: attribution ? 'member-attribution-pending' : 'integration-result-pending' }) };
    }
    successfulDeliverySplit(root) {
        const parent = this.store.tickets.get(root), children = this.splits.children(root);
        return parent && this.splits.isParent(root) && this.splits.parentOf(root) === undefined && !this.splits.failed(root)
            && children.length >= 2 && ['completed', 'merged'].includes(parent.ended?.outcome ?? '')
            && children.every(id => ['completed', 'merged'].includes(this.store.tickets.get(id)?.ended?.outcome ?? '')) ? parent : undefined;
    }
    deliveryResultSettled(parent, ownReplyId) {
        const trigger = this.store.triggers.get(parent.origin.triggerId);
        const channel = trigger?.channel ?? parent.channels[0];
        if (!channel)
            return true;
        const task = channel.address.task;
        if (task !== undefined) {
            try {
                return this.a2a.answered(task) || this.d.receiptLedger?.(task) === 'settled';
            }
            catch {
                return true;
            }
        }
        // Workbench result messages commit as sent in this store. An exact integration witness
        // may exclude its own reply, but not another reply or an unattributed A2A settlement.
        return this.store.messages.some(r => r.message.ticketId === parent.id && r.message.kind === 'reply' && r.status === 'sent' && r.message.id !== ownReplyId);
    }
    acceptedDeliveryGroup(root) {
        const group = this.deliverables.pendingFor(root);
        if (group.length < 2 || !group.every(p => p.reportingTicket !== root && this.deliveryRoot(p.reportingTicket) === root
            && this.store.tickets.get(p.reportingTicket)?.inputs.some(n => n.kind === 'note' && n.id === 'deliverable-intent:' + p.intentId)))
            return undefined;
        return group;
    }
    deliverySplitVersion(root) {
        const parent = this.store.tickets.get(root);
        const children = this.splits.children(root).map(id => {
            const t = this.store.tickets.get(id);
            return { id, origin: t.origin, ended: t.ended, assignments: t.assignments, inputs: t.inputs.map(n => n.id) };
        });
        return createHash('sha256').update(JSON.stringify({ root, origin: parent.origin, ended: parent.ended, children })).digest('hex');
    }
    integrationReply(i) {
        try {
            const note = this.store.tickets.get(i.root)?.inputs.find(n => n.kind === 'note' && n.id === 'deliverable-integration:' + i.intentId);
            return note?.kind === 'note' ? this.store.messages.get(JSON.parse(note.text).replyId) : undefined;
        }
        catch {
            return undefined;
        }
    }
    integrationDelivered(i) {
        // #1510 item 3: once seen delivered it stays so; after retention archives the root, its reply is archived with it.
        if (this.deliverables.wasPublished(i.root))
            return true;
        const reply = this.integrationReply(i);
        if (!reply || reply.status === 'dropped')
            return false;
        if (reply.status === 'sent')
            return true;
        try {
            const task = reply.message.channel.source === 'a2a' ? reply.message.channel.address.task : undefined;
            return task !== undefined && (this.a2a.answered(task) || this.d.receiptLedger?.(task) === 'settled');
        }
        catch {
            return false;
        }
    }
    integrationProblem(root) {
        const i = this.deliverables.integration(root);
        if (!i || this.integrationDelivered(i))
            return undefined;
        const reply = this.integrationReply(i);
        return reply?.status === 'dropped' ? 'integration result not delivered: ' + (reply.reason ?? 'dropped') : 'integration result awaits formal delivery';
    }
    acceptedIntegration(i) {
        const parent = this.successfulDeliverySplit(i.root);
        // #1549: the split's snapshot holds until the integration is projected. A projected one is checked by its witness, its
        // reply and its declarations: a later input on a part (a review note, a message) leaves its row, while a part or the
        // parent no longer completed, or a new pending declaration on the split, still takes it away.
        if (!parent || JSON.stringify(this.splits.children(i.root)) !== JSON.stringify(i.children) || (i.projected !== true && this.deliverySplitVersion(i.root) !== i.splitVersion))
            return false;
        if (!i.declarations.every(p => this.deliveryRoot(p.reportingTicket) === i.root
            && this.store.tickets.get(p.reportingTicket)?.inputs.some(n => n.kind === 'note' && n.id === 'deliverable-intent:' + p.intentId)))
            return false;
        if (i.declarations.some(p => this.store.tickets.get(p.reportingTicket)?.assignments.find(a => a.id === p.assignmentId)?.report?.state !== 'ready'))
            return false;
        const note = parent.inputs.find(n => n.kind === 'note' && n.id === 'deliverable-integration:' + i.intentId);
        if (note?.kind !== 'note')
            return false;
        try {
            const witness = JSON.parse(note.text);
            const { projected: _projected, ...original } = i;
            const message = this.store.messages.get(witness.replyId)?.message;
            return witness.version === 1 && JSON.stringify(witness.integration) === JSON.stringify(original)
                && message?.id === witness.replyId && message.ticketId === i.root && message.kind === 'reply' && message.text === i.text
                && (i.projected === true || !this.deliveryResultSettled(parent, message.id))
                && (i.projected === true ? this.deliverables.pendingFor(i.root).length === 0 : JSON.stringify(this.acceptedDeliveryGroup(i.root)) === JSON.stringify(i.declarations));
        }
        catch {
            return false;
        }
    }
    /**
     * #1510 item 3: a completed split whose parts' declarations differ, that the router can still integrate (what
     * `integrateDeliveryResult` takes): no integration yet, its formal result not settled, its parts' declarations the accepted
     * group. Team health lists each such split as `deliverable-conflict`, and a full ledger counts it as the router's (review
     * of #1546, round two, S1). Throws when the split's ancestry cannot be read.
     */
    integrableConflict(root) {
        const parent = this.successfulDeliverySplit(root);
        const group = parent === undefined || this.deliverables.integration(root) !== undefined || this.deliveryResultSettled(parent) ? undefined : this.acceptedDeliveryGroup(root);
        return parent === undefined || group === undefined ? undefined : { parent, group };
    }
    /** #1542: what fills a full delivery ledger, counted by who settles it (review of #1546, S1). */
    fullLedgerText() {
        const roots = this.deliverables.pendingRoots();
        const integrated = new Set(this.deliverables.integrations().map(i => i.root));
        const conflicts = new Set(this.deliverables.conflicts().map(c => c.deliverableId));
        // Only a split team health lists waits for the router; one whose result went out already, or whose ancestry cannot be
        // read, has no row and nothing the router can do: it stays until retention (round two, S1). An integrated one of several
        // members leaves once its result is delivered (#1550).
        const listed = (root) => { try {
            return conflicts.has(root) && this.integrableConflict(root) !== undefined;
        }
        catch {
            return false;
        } };
        let open = 0, router = 0, kept = 0;
        for (const root of roots) {
            const parent = this.store.tickets.get(root);
            if (integrated.has(root) || parent === undefined)
                kept++;
            else if (parent.ended === undefined)
                open++;
            else if (listed(root))
                router++;
            else
                kept++;
        }
        const causes = [
            open > 0 ? `${String(open)} wait for their split's parent ticket to complete, as its members complete their parts` : '',
            router > 0 ? `${String(router)} wait for the router to integrate their completed split (team health lists each such split as deliverable-conflict)` : '',
            kept > 0 ? `${String(kept)} belong to splits whose result is settled or integrated already, whose parent is archived, or whose ancestry cannot be read: integrated ones of several members leave once their result is delivered, the others when state retention archives the split` : '',
        ].filter(cause => cause !== '');
        return `the delivery ledger is full: ${String(roots.length)} final-delivery declarations wait (${causes.join('; ')}); report not accepted. Report again once some of them are settled`;
    }
    recoverDeliveries() {
        this.deliverables.recover(p => {
            if (this.store.loadError !== undefined)
                return false;
            const source = this.store.tickets.get(p.reportingTicket);
            if (source?.inputs.some(input => input.id === 'deliverable-intent:' + p.intentId && input.kind === 'note') !== true)
                return null;
            const final = this.store.tickets.get(p.deliverableId);
            if (p.deliverableId !== p.reportingTicket && final?.ended?.outcome !== 'completed' && final?.ended?.outcome !== 'merged')
                return final?.ended ? null : false;
            return true;
        }, this.store.loadError === undefined);
        this.deliverables.recoverIntegrations(i => this.store.loadError !== undefined ? false : this.store.tickets.get(i.root)?.inputs.some(n => n.kind === 'note' && n.id === 'deliverable-integration:' + i.intentId) !== true ? null : this.acceptedIntegration(i), i => this.integrationDelivered(i));
    }
    deliveryArtifacts(id, messageId) {
        this.recoverDeliveries();
        const integration = this.deliverables.integration(id);
        if (integration && !this.integrationDelivered(integration)) {
            const reply = this.integrationReply(integration);
            const row = this.deliverables.integrationArtifact(id);
            // This callback runs only after sendReply classified a first non-attention formal result.
            // An unrelated reply/fallback cannot borrow the unpublished integration's artifact.
            if (reply?.status === 'pending' && reply.message.id === messageId && row && this.acceptedIntegration(integration))
                return [{ kind: 'deliverable', id: row.deliverableId, title: row.result }];
            // #1537: declarations from several members wait for R5's attribution contract, so there is no row to point at. The
            // result still goes to the requester, with no artifact; the row stays pending until R5 is approved.
            if (reply?.status === 'pending' && reply.message.id === messageId && !row && integration.projected !== true
                && new Set(integration.declarations.map(p => p.memberSession)).size > 1 && this.acceptedIntegration(integration))
                return [];
            throw Error(this.integrationProblem(id) ?? 'integration attribution is unconfirmed');
        }
        if (!this.deliverables.ready || this.deliverables.hasPendingTicket(id))
            throw Error('delivery ledger unconfirmed; receipt retained for retry');
        return this.deliverables.forTicket(id).map(row => ({ kind: 'deliverable', id: row.deliverableId, title: row.result }));
    }
    deliveryTeam() {
        const canvas = this.settingsValue.canvas;
        const address = canvas === undefined ? undefined : this.d.peerTeamAddress?.(canvas)?.replace(/@[a-f0-9]+$/i, '');
        return address?.includes('/canvas/') ? address : null;
    }
    deliveryLabel() { const canvas = this.settingsValue.canvas; return canvas === undefined ? 'primary' : this.d.canvasLabel?.(canvas) ?? canvas; }
    deliverableRows() {
        try {
            this.recoverDeliveries();
        }
        catch { /* retain pending intent, never fabricate a row */ }
        return this.deliverables.list().map(row => ({ ...row, displayId: this.deliveryLabel().replace(/\s/g, '') + '-' + row.deliverableId.slice(0, 8) }));
    }
    scoreDeliverable(proof, id, score, reason, feedback) {
        try {
            this.recoverDeliveries();
        }
        catch {
            return { ok: false, code: 'storage', error: 'integration delivery is unconfirmed' };
        }
        return this.deliverables.score(proof, this.d.decisionTeamId || 'primary', id, score, reason ?? '', feedback ?? '', this.deliveryLabel());
    }
    skipDeliverable(proof, id, reason, feedback = '') {
        try {
            this.recoverDeliveries();
        }
        catch {
            return { ok: false, code: 'storage', error: 'integration delivery is unconfirmed' };
        }
        return this.deliverables.skip(proof, this.d.decisionTeamId || 'primary', id, reason, feedback ?? '', this.deliveryLabel());
    }
    deliveryRoot(id) {
        const path = new Set();
        for (let depth = 0; depth < 16; depth++) {
            if (path.has(id))
                throw Error('split ancestry cycle');
            path.add(id);
            const parent = this.splits.parentOf(id);
            if (!parent)
                return id;
            id = parent;
        }
        throw Error('split ancestry too deep');
    }
    deliveryMetadata(ticketId, assignmentId, member, input) {
        const at = this.now(), ticket = this.store.tickets.get(ticketId);
        const ids = new Set(), events = new Set(), seen = new Set();
        const root = (id) => this.deliveryRoot(id);
        const family = (id) => {
            if (ids.has(id))
                return;
            ids.add(id);
            for (const child of this.splits.children(id))
                family(child);
        };
        const final = root(ticketId);
        for (let id = final; id !== undefined;) {
            if (seen.has(id))
                throw Error('rework ancestry cycle');
            seen.add(id);
            family(id);
            const link = this.named.reworkLink(id);
            if (!link)
                break;
            events.add('return:' + link.event);
            id = root(link.previous);
        }
        const previous = this.deliverables.list().find(row => row.ticketIds.some(id => ids.has(id)));
        for (const review of this.reviews.list())
            if (previous !== undefined && (ticket.follows ?? []).some(f => !f.closed) && ids.has(review.ticketId)) {
                const failures = [...(review.deliveryFailures ?? []), ...(review.verdict?.checked === 'verified' && !review.verdict.pass ? [{ task: review.task, head: review.head, at: review.verdict.at }] : [])];
                for (const fail of failures)
                    if (Date.parse(fail.at) > Date.parse(previous.window.end) && Date.parse(fail.at) <= Date.parse(at))
                        events.add('review:' + fail.task + ':' + fail.head);
            }
        const assignment = ticket.assignments.find(a => a.id === assignmentId);
        const roots = [...seen].map(id => this.store.tickets.get(id)).filter((t) => t !== undefined);
        const starts = roots.flatMap(t => t.assignments.map(a => a.startedAt ?? a.createdAt)).filter(t => Number.isFinite(Date.parse(t))).sort();
        const activeBinding = this.executor.bindingFor(member, ticketId);
        const memberStart = activeBinding?.assignmentId === assignmentId ? assignment?.startedAt ?? assignment?.createdAt : undefined;
        return { deliverableId: final, ticketIds: [...ids], team: this.deliveryTeam(), memberSession: member,
            seatId: this.named.seatIdOf(member) ?? null, start: starts[0] ?? ticket.createdAt, lifecycleSource: starts.length ? 'root-assignment' : 'ticket-created-at', memberStart: memberStart ?? null,
            at, assignmentId, reportingTicket: ticketId, input, reworkEvents: [...events] };
    }
    /** Design D1: the ticket follows the pull request its member named, so `ready` ends it only when that pull request ends. */
    followPullRequest(ticketId, url) {
        const pull = parsePullRequest(url);
        if (pull === undefined)
            return { ok: false, code: 'pull-request', error: 'pull_request must be a GitHub pull request URL' };
        const repo = this.executor.repoOfTicket(ticketId);
        if (repo !== undefined && repo.toLowerCase() !== pull.repo.toLowerCase())
            return { ok: false, code: 'pull-request', error: `that pull request is in ${pull.repo}; this ticket works in ${repo}` };
        try {
            this.engine.bindThread(ticketId, { source: GITHUB_SOURCE, id: pull.id }, true);
        }
        catch (error) {
            return { ok: false, code: 'refused', error: error instanceof Error ? error.message : String(error) };
        }
        return undefined;
    }
    /** A report named a ticket this member does not hold: refused and counted, naming the ones it does. */
    notYours(member, ticketId) {
        this.noteRefusal('superagent-wrong-id', { caller: member, target: ticketId });
        const held = this.executor.list().filter(b => b.member === member).map(b => b.ticketId);
        return { ok: false, code: 'not-yours', error: `ticket ${ticketId} is not assigned to this session (any more), and nothing was changed. ${held.length > 0 ? `Your tickets: ${held.join(', ')}. Copy the id exactly; if that was an old ticket, stop working on it.` : 'You hold no ticket now: stop working on it and do not report on it again.'}` };
    }
    /**
     * #125 S7 (owner ruling 2026-12-14): a session's formal `[A2A receipt]` to another session never settles off-chain.
     * The team router carries it instead, as a note that settles nothing: the router hands a result or a question to the
     * person from its own session, and the dispatcher's owed row stays owed until the router's receipt channel answers it.
     * A member session may relay only its own text; a session outside the team gets the same refusal as the route it
     * replaced. Nothing is written when the router cannot be reached — the caller is told why.
     */
    relaySessionReceipt(session, requester, text) {
        if (this.toolRoleOf(session) !== 'member') {
            this.noteRefusal('superagent-receipt-relay', { caller: session });
            return { ok: false, code: 'not-team-session', error: 'this session belongs to no team on this host, so there is no router to carry its formal receipt' };
        }
        const router = this.settingsValue.router;
        if (router === undefined || router === '') {
            this.noteRefusal('superagent-receipt-relay', { caller: session });
            return { ok: false, code: 'router-unavailable', error: 'the team has no router session, so there is no receipt channel to carry this formal receipt' };
        }
        let out;
        try {
            out = this.d.deliverToSession(router, `[superagent receipt note] from ${session} for ${requester} · the original task stays owed. Review the quoted outcome and use the team's existing receipt channel if it belongs to your team.\n${clip(text, 4_000)}`);
        }
        catch (error) {
            const acceptanceUnknown = error instanceof FollowupAcceptanceUnknown;
            this.noteRefusal('superagent-receipt-relay', { caller: session, target: router });
            return acceptanceUnknown
                ? { ok: false, code: 'router-acceptance-unknown', error: 'the team router acceptance is unknown and the receipt note may already be in its inbox' }
                : { ok: false, code: 'router-unavailable', error: 'the team router could not accept the receipt note through its session delivery channel' };
        }
        if (typeof out === 'boolean' ? !out : !out.ok) {
            this.noteRefusal('superagent-receipt-relay', { caller: session, target: router });
            return { ok: false, code: 'router-unavailable', error: `the team router ${router} is not reachable, so the formal receipt was not carried` };
        }
        return { ok: true, delivered: true };
    }
    /** The router hears a report in its own session, so it can hand a result or a question to the person. */
    relayReport(ticketId, state, summary, held = false) {
        const router = this.settingsValue.router, ticket = this.store.tickets.get(ticketId);
        if (router === undefined || ticket === undefined)
            return;
        const stage = ticket.ended ? { stage: 'ended', outcome: ticket.ended.outcome } : ticketStage(ticket);
        const question = ticket.attention === undefined ? ''
            : held || this.questionGate.held(ticket.id) ? `\nThe team's observer has this ticket's question first (${questionToken(ticket.id)}): do not send it to the person yet. The host passes it on by this same route if the observer does not settle it within the hour.`
                : `\nquestion for the person (send it with superagent_reply purpose attention, copied exactly): ${ticket.attention.question}`;
        // The owner asked for this in the router's own session, and reads the answer there: superagent_reply goes to the team page.
        const inChat = (state === 'ready' || state === 'failed' || state === 'dropped' || ticket.attention !== undefined) && ticket.origin.triggerIds.some(id => this.ruleChanges.filedFromChat(id))
            ? '\nThe owner asked for this in this session: besides superagent_reply, tell them here in plain words what came of it, or what you need from them.' : '';
        this.d.deliverToSession(router, `[superagent report] ticket ${ticket.id} «${ticket.title}» · ${state} · stage ${JSON.stringify(stage)}\n${clip(summary, 2_000)}${question}${inChat}`);
    }
    /** The team's A2A address: requests to it are Triggers, so they take no target queue slot. */
    get a2aAddress() { return this.settingsValue.sources.a2a ? this.a2a.address : undefined; }
    /** Whether an approved outbound card is being sent to `target` right now (its decision is the sender scope then). */
    outboundAuthorizes(target) { return this.outbound.authorizes(target); }
    /** superagent-root-team S5: whether `target` is one of this root's child teams (its address, with or without `@<fp8>`). */
    childAuthorizes(target) {
        try {
            return this.childTeams().some(child => target === child.ref || target === child.ref.replace(/@[0-9a-f]{8}$/, ''));
        }
        catch {
            return false;
        }
    }
    /** S5: the root team identities this team takes requests from (on its bot list, with the root rule). */
    admittedRoots() {
        const now = this.settingsValue;
        return now.rules.some(rule => rule.name === ROOT_RULE && rule.enabled) ? now.bots.a2a.filter(handle => handle.startsWith('superagent-team/')) : [];
    }
    /** #1019: the requesting member or observer session behind a workbench Trigger, if any. */
    workbenchProposerOfTrigger(trigger) {
        if (trigger?.actor.source !== 'workbench')
            return undefined;
        const member = memberOfActor(trigger.actor.id);
        if (member !== undefined && member !== '')
            return { kind: 'member', target: member };
        const observer = observerOfActor(trigger.actor.id);
        if (observer !== undefined && observer !== '')
            return { kind: 'observer', target: observer };
        return undefined;
    }
    /** #1019: resolve the requesting member or observer session for a workbench Outbox message. */
    workbenchProposerOf(message) {
        if (message.channel.source !== 'workbench')
            return undefined;
        const triggerId = message.channel.address.trigger;
        let trigger = triggerId !== undefined && triggerId !== '' ? this.store.triggers.get(triggerId) : undefined;
        if (trigger === undefined && message.ticketId !== undefined) {
            const ticket = this.store.tickets.get(message.ticketId);
            trigger = ticket !== undefined ? this.store.triggers.get(ticket.origin.triggerId) : undefined;
        }
        return this.workbenchProposerOfTrigger(trigger);
    }
    /** #1019: format a workbench thread reply/receipt for delivery to the requesting member or observer session. */
    formatWorkbenchProposerReply(message) {
        const triggerId = message.channel.address.trigger;
        const ticket = message.ticketId !== undefined ? this.store.tickets.get(message.ticketId) : undefined;
        const parts = [`thread ${message.channel.thread}`];
        if (triggerId !== undefined && triggerId !== '')
            parts.push(`trigger ${triggerId}`);
        if (message.ticketId !== undefined)
            parts.push(`ticket ${message.ticketId}${ticket !== undefined ? ` «${ticket.title}»` : ''}`);
        parts.push(message.kind);
        return `[superagent reply] ${parts.join(' · ')}\n${message.text}`;
    }
    /**
     * #1019: deliver one pending workbench reply/receipt to its requesting member (local or remote) or observer session.
     * Leaves status `pending` when unloaded or delivery fails, and marks `sent` only after real delivery succeeds.
     */
    deliverWorkbenchProposerReply(row) {
        if (this.handedOver.has(row.message.id)) {
            this.recordReplySent(row.message.id);
            return;
        }
        const proposer = this.workbenchProposerOf(row.message);
        if (proposer === undefined) {
            this.store.atomic(() => {
                const now = this.store.messages.get(row.message.id);
                if (now?.status === 'pending')
                    this.store.messages.save({ ...now, retry: undefined, status: 'sent', sentAt: this.now() });
            });
            return;
        }
        const text = this.formatWorkbenchProposerReply(row.message);
        const remote = proposer.kind === 'member' ? this.settings.remoteMembers.find(r => r.ref === proposer.target) : undefined;
        const looksRemote = proposer.kind === 'member' && (proposer.target.includes('@') || proposer.target.includes('/'));
        if (remote !== undefined || looksRemote) {
            if (remote === undefined)
                return;
            if (remote.platform === PI_PLATFORM) {
                this.store.atomic(() => {
                    const now = this.store.messages.get(row.message.id);
                    if (now?.status === 'pending')
                        this.store.messages.save({ ...now, retry: undefined, status: 'dropped', droppedAt: this.now(), reason: 'gone' });
                });
                return;
            }
            if (this.d.signedPost === undefined || remote.url === '')
                return;
            this.sending.add(row.message.id);
            void this.d.signedPost(remote.url, '/a2a/superagent-member', {
                op: 'reply',
                member: remote.ref.replace(/@[0-9a-f]{8}$/, ''),
                ...(row.message.ticketId !== undefined ? { ticket: row.message.ticketId } : {}),
                thread: row.message.channel.thread,
                text,
            }).then(out => {
                if (out?.ok === true) {
                    this.recordHandedOver(row.message.id);
                    this.recordReplySent(row.message.id);
                    return;
                }
                this.d.logger.warn('superagent: workbench reply %s to remote member %s remains pending', row.message.id, proposer.target);
            }).catch(() => {
                this.d.logger.warn('superagent: workbench reply %s to remote member %s failed; remains pending', row.message.id, proposer.target);
            }).finally(() => { this.sending.delete(row.message.id); });
            return;
        }
        if (this.d.sessionLoaded !== undefined && !this.d.sessionLoaded(proposer.target))
            return;
        this.sending.add(row.message.id);
        try {
            // #1252: the real host answers `{ ok, messageId }` for a session that took the text, not `true`.
            const out = this.d.deliverToSession(proposer.target, text, undefined, { oncePending: true });
            if (!(typeof out === 'boolean' ? out : out.ok))
                return;
            this.recordHandedOver(row.message.id);
            this.recordReplySent(row.message.id);
        }
        catch (error) {
            this.d.logger.warn('superagent: workbench reply %s to %s failed; remains pending: %s', row.message.id, proposer.target, String(error));
        }
        finally {
            this.sending.delete(row.message.id);
        }
    }
    /** #1252: record a handed-over reply as sent; a failed write is retried on a later pass without handing it over again. */
    recordReplySent(id) {
        try {
            this.store.atomic(() => {
                const now = this.store.messages.get(id);
                if (now?.status === 'pending')
                    this.store.messages.save({ ...now, retry: undefined, status: 'sent', sentAt: this.now() });
            });
            this.handedOver.delete(id);
        }
        catch {
            this.d.logger.warn('superagent: workbench reply %s was delivered but its status could not be persisted', id);
        }
    }
    /**
     * #1019: ended tickets originating from a member or observer workbench request get a closeout receipt on their thread
     * (queued in Outbox and delivered to the requesting session) if no result reply went out in time.
     */
    receiptEndedWorkbenchRequests() {
        const now = Date.parse(this.now());
        if (!Number.isFinite(now))
            return false;
        let queued = false;
        const recentEnded = this.store.tickets.where((ticket) => {
            if (ticket.ended === undefined || this.splits.parentOf(ticket.id) !== undefined)
                return false;
            if (this.store.triggers.sourceOf(ticket.origin.triggerId) !== 'workbench')
                return false;
            if (this.store.messages.has(`wb-end:${ticket.id}`))
                return false;
            const endedMs = Date.parse(ticket.ended.at);
            if (!Number.isFinite(endedMs))
                return false;
            const since = now - endedMs;
            const grace = ticket.ended.outcome === 'stopped' || ticket.ended.outcome === 'closed' ? 0 : END_RECEIPT_GRACE_MS;
            return since >= grace && since <= END_RECEIPT_HORIZON_MS;
        });
        for (const ticket of recentEnded) {
            const trigger = this.store.triggers.get(ticket.origin.triggerId);
            if (trigger?.source !== 'workbench' || trigger.channel === undefined)
                continue;
            if (this.workbenchProposerOfTrigger(trigger) === undefined)
                continue;
            const endedMs = Date.parse(ticket.ended.at);
            const since = now - endedMs;
            const grace = ticket.ended.outcome === 'stopped' || ticket.ended.outcome === 'closed' ? 0 : END_RECEIPT_GRACE_MS;
            if (since < grace)
                continue;
            const id = `wb-end:${ticket.id}`;
            if (this.store.messages.get(id) !== undefined)
                continue;
            const readyAt = [...ticket.assignments].reverse().find(a => a.report?.state === 'ready')?.report?.at;
            const sinceReply = readyAt !== undefined && readyAt < ticket.ended.at ? readyAt : ticket.ended.at;
            const replied = this.store.messages.some(row => row.message.ticketId === ticket.id && row.message.channel.source === 'workbench' && row.status !== 'dropped'
                && (row.message.kind === 'notice' || (row.message.kind === 'reply' && row.queuedAt >= sinceReply)));
            if (replied)
                continue;
            const summary = [...ticket.assignments].reverse().find(a => a.report !== undefined)?.report?.summary;
            const split = this.splitView(ticket.id);
            const ended = split?.outcome ?? ticket.ended.outcome;
            const text = clip(`工单「${ticket.title}」已结束（${ended}）${summary !== undefined ? `：${summary}` : '。'} Ticket «${ticket.title}» ended (${ended}).`, split !== undefined ? 3_500 : 1_000);
            this.store.atomic(() => {
                if (this.store.messages.get(id) !== undefined)
                    return;
                this.store.messages.save({ message: { id, channel: trigger.channel, text, kind: 'notice', ticketId: ticket.id }, status: 'pending', queuedAt: this.now() });
            });
            queued = true;
        }
        return queued;
    }
    /** Send pending Channel messages (workbench proposer replies, a2a, github); failed sends stay pending for retry. */
    flushOutbox() {
        for (const row of this.store.messages.pending()) {
            if (this.sending.has(row.message.id))
                continue;
            if (row.message.channel.source === 'workbench') {
                if (!this.settingsValue.paused)
                    this.deliverWorkbenchProposerReply(row);
                continue;
            }
            if (row.message.channel.source !== 'a2a' && row.message.channel.source !== GITHUB_SOURCE)
                continue;
            const github = row.message.channel.source === GITHUB_SOURCE;
            // Design github-issues G5: a reply on an issue's thread goes back as a comment while the source is on.
            if (this.settingsValue.paused || (github ? this.settingsValue.sources.github !== true : !this.a2a.allowed(row.message)))
                continue;
            // #918: a failed A2A reply stays pending, but not eligible on every five-second pass.
            if (!github && row.retry !== undefined) {
                const nowMs = Date.parse(this.now());
                if (!validReplyRetry(row.retry) || !Number.isFinite(nowMs))
                    continue;
                if (nowMs < Date.parse(row.retry.nextAt))
                    continue;
            }
            // Persist the next eligible time BEFORE side effects: a restart in the send/catch window cannot bypass cooldown.
            if (!github)
                this.store.atomic(() => {
                    const current = this.store.messages.get(row.message.id);
                    if (current?.status === 'pending')
                        this.store.messages.save({ ...current, retry: failedReplyRetry(current.retry, Date.parse(this.now())) });
                });
            this.sending.add(row.message.id);
            void (github ? this.issues.send(row.message.channel.address, row.message.text) : this.a2a.send(row.message)).then(result => {
                this.store.atomic(() => {
                    const now = this.store.messages.get(row.message.id);
                    if (now === undefined || now.status !== 'pending')
                        return;
                    this.store.messages.save(result === 'sent' ? { ...now, retry: undefined, status: 'sent', sentAt: this.now() } : { ...now, retry: undefined, status: 'dropped', droppedAt: this.now(), reason: 'gone' });
                });
            }, (_error) => {
                // Extend from failure completion too: a slow failed attempt must not consume its own cooldown.
                if (!github)
                    this.store.atomic(() => {
                        const current = this.store.messages.get(row.message.id);
                        if (current?.status !== 'pending' || current.retry === undefined || !validReplyRetry(current.retry))
                            return;
                        const failedAt = monotonicRetryTime(current.retry, Date.parse(this.now()));
                        // Preserve Source semantics: even at the age limit, a recovered send succeeds first.
                        // Only another failed attempt can end a reply that remained unsent for 24 hours.
                        if (failedAt - Date.parse(current.retry.firstFailedAt) >= REPLY_RETRY_MAX_AGE_MS) {
                            this.store.messages.save({ ...current, retry: undefined, status: 'dropped', droppedAt: this.now(), reason: 'reply-unsent-24h' });
                            return;
                        }
                        this.store.messages.save({ ...current, retry: extendReplyRetry(current.retry, failedAt) });
                    });
                // The Source health owns the safe refusal reason. Command errors can contain private reply text.
                this.d.logger.warn(this.store.messages.get(row.message.id)?.status === 'dropped' ? 'superagent: reply %s remained unsent for 24 hours after another failed attempt' : 'superagent: reply %s remains pending; retry is delayed', row.message.id);
            })
                .catch(() => { this.d.logger.warn('superagent: reply status could not be persisted; original checkpoint retained'); })
                .finally(() => { this.sending.delete(row.message.id); });
        }
    }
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
    reevaluate(triggerId) {
        const trigger = this.store.triggers.get(triggerId);
        if (trigger === undefined)
            return { ok: false, code: 'unknownTrigger', error: 'no such trigger' };
        // Judged on its own again, a part request would be admitted as its request was, and its Eval, held while the split's
        // cleanup lists it, would reach the router once retention drops the cleanup, after the request ended.
        if (trigger.meta?.splitOf !== undefined) {
            const origin = this.splitOriginOf(triggerId);
            // Review of #1526 (should-fix 1): judging the request again does nothing either. It already started that ticket, so
            // the engine ignores it at once (`startedTicket`): say where the part's work is instead.
            const parent = String(trigger.meta.splitOf);
            // Review of #1535 (should-fix 2): once the split went through, the part's work is in its own ticket, which the parent
            // lists; the parent only coordinates. A failed split has no parts, and its parent runs as one ticket.
            const own = this.splits.children(parent).find(id => this.store.tickets.get(id)?.origin.triggerId === triggerId);
            const where = own !== undefined ? `its work is in its own ticket ${own}, one part of that ticket`
                : `its work is in that ticket${origin === undefined ? ', which has left the team state' : ', which runs as one ticket once the split\'s cleanup is confirmed'}`;
            return { ok: false, code: 'splitPart', error: `this message is the host's copy of ${origin === undefined ? 'a request' : `request ${origin}`}, made for one part of the split of ticket ${parent}; `
                    + `a part is not judged on its own: ${where}` };
        }
        const task = trigger.source === 'a2a' ? trigger.channel?.address.task : undefined;
        if (task !== undefined && this.a2a.answered(task))
            return { ok: false, code: 'answered', error: 'its sender already has the formal outcome of this A2A message; ask the sender to send it again' };
        const queued = this.engine.reevaluate(triggerId);
        this.pass();
        return { ok: true, queued };
    }
    /**
     * #1519: the request a split's part request was cloned from, the origin of its parent ticket (S2); undefined for any other
     * trigger, and for a part whose parent ticket has left the team state. Only {@link splitParent} writes `splitOf`: a
     * message's `meta` is the host's, not its sender's. The gate asks it about the non-human triggers it judges from neither
     * an observer nor a member, so any other trigger is answered without a copy.
     */
    splitOriginOf(triggerId) {
        if (!this.store.triggers.isSplitPart(triggerId))
            return undefined;
        const parentId = this.store.triggers.get(triggerId)?.meta?.splitOf;
        return typeof parentId === 'string' ? this.store.tickets.get(parentId)?.origin.triggerId : undefined;
    }
    /**
     * #1519, the upgrade case: a host before #1522 could raise a `sender` card for a split's part request. Such a card holds
     * its sender's one waiting card, so the sender's next message is refused without one; on a host before #1526, taking it
     * queued the part request into an Eval that never ended. Take it back: a part request is the host's copy of the request,
     * and its split decides it.
     */
    withdrawPartSenderCards() {
        for (const card of this.decisions.open()) {
            if (card.source !== 'sender' || !this.store.triggers.isSplitPart(card.by))
                continue;
            this.decisions.withdraw(card.id);
            this.d.logger.info('superagent: took back sender card %s, raised for split part request %s', card.id, card.by);
        }
    }
    /** Design M12: the owner's choice on a message's `sender` card: waiting, taken (either way) or declined; undefined with no card. */
    senderChoice(triggerId) {
        if (this.decisions.open().some(card => card.source === 'sender' && card.by === triggerId))
            return 'hold';
        const decided = this.decisions.lastDecided('sender', triggerId)?.decided?.text;
        if (decided === undefined)
            return undefined;
        return decided.startsWith(`决定：${SENDER_TAKE}`) ? 'taken' : 'declined';
    }
    /**
     * Design M12: a message the gate refused only for its sender not being on the bot list waits on a `sender` card for the
     * owner, within limits: one waiting card per sender, {@link SENDER_CARDS_MAX} at a time, a message at most a day old.
     * @returns the message's state; `listed` (its sender has been put on the list since it was refused), `busy` (its sender
     * already has a card waiting) or `full` (too many wait) when it gets no card for that, so its refusal can say so;
     * undefined when it is not held for another reason (refused as before).
     */
    senderHold(triggerId) {
        const known = this.senderChoice(triggerId);
        if (known !== undefined)
            return known;
        const trigger = this.store.triggers.get(triggerId);
        if (trigger === undefined || trigger.source !== 'a2a' || trigger.human === true || trigger.channel?.address.task === undefined)
            return undefined;
        if (Date.parse(this.now()) - Date.parse(trigger.at) > SENDER_HOLD_MAX_AGE_MS || this.a2a.answered(trigger.channel.address.task))
            return undefined;
        // A card would call a listed sender unlisted: the message was judged before the listing, and a new one is judged anew.
        if (this.settingsValue.bots.a2a.includes(trigger.actor.id))
            return 'listed';
        const open = this.decisions.open().filter(card => card.source === 'sender');
        if (open.some(card => this.store.triggers.get(card.by)?.actor.id === trigger.actor.id))
            return 'busy';
        if (open.length >= SENDER_CARDS_MAX)
            return 'full';
        const who = trigger.actor.id;
        const out = this.decisions.propose({ source: 'sender', by: triggerId, at: this.now(),
            question: clip(`${who} 发来一条需求，发送方不在团队名单上：接不接？`, 400),
            reason: clip(`发送方不在团队的 A2A 名单上，团队不会自己接。需求原文：\n${trigger.text}`, 3_000),
            spec: { level: 'P1', options: [SENDER_TAKE, SENDER_TAKE_LIST, SENDER_DECLINE], recommended: SENDER_TAKE } });
        if (!out.ok) {
            this.d.logger.warn('superagent: no sender card for %s: %s', triggerId, out.error);
            return undefined;
        }
        this.d.logger.info('superagent: A2A message %s from %s waits on the owner (card %s)', triggerId, trigger.actor.id, out.id);
        return 'hold';
    }
    /** Staffing changes (S1a): one confirmation card on this team for a change; its id. */
    proposeStaffingCard(changeId, question, reason, level) {
        const out = this.decisions.propose({ source: 'staffing', by: changeId, question: clip(question, 400), reason: clip(reason, 3_000), at: this.now(), spec: { level, options: [STAFFING_CONFIRM, STAFFING_REFUSE], recommended: STAFFING_CONFIRM } });
        return out.ok ? out.id : undefined;
    }
    /** Take back one undecided confirmation card of a change: it is covered, or the change is over. */
    withdrawStaffingCard(cardId) { if (this.decisions.get(cardId)?.source === 'staffing')
        this.decisions.withdraw(cardId); }
    /** The router decided (a routing call): its turns work again, and a failure it had is over. */
    routerDecided() { this.routerFailure = undefined; }
    /** One pass: expire or start due Evals, then deliver what waits for the router. */
    /** When the team's MCP tool lists were last read (0: read on the next pass). */
    mcpReadAt = 0;
    mcpReading = false;
    /** Read the MCP servers' tool lists: on the first pass, after a settings save, and every 5 minutes while one is not ready. */
    readMcpTools() {
        const servers = this.settingsValue.mcp ?? [];
        if (servers.length === 0 || this.mcpReading)
            return;
        const now = Date.parse(this.now());
        const notReady = this.mcp.status().some(s => s.state !== 'ready');
        if (this.mcpReadAt !== 0 && (!notReady || now - this.mcpReadAt < 5 * 60_000))
            return;
        this.mcpReadAt = now;
        this.mcpReading = true;
        void this.mcp.refreshAll().catch(error => { this.d.logger.warn('superagent: team MCP tool lists not read: %s', String(error)); }).finally(() => { this.mcpReading = false; });
    }
    /** Consume only the answered version, using the same unsent-reply withdrawal as the engine. Call inside a state transaction. */
    consumeAnsweredQuestion(ticket, version) {
        this.outbox.withdraw(key('attention-reply', version));
        if (ticket.attention?.id !== version)
            return false;
        delete ticket.attention;
        ticket.updatedAt = this.now();
        this.store.tickets.save(ticket);
        return true;
    }
    /** Recover old owner answers that reached their ticket but left that same question waiting. */
    reconcileAnsweredQuestions() {
        if (!this.decisions.observerStorageReady)
            return;
        const answered = (ticket) => {
            if (ticket.ended !== undefined || ticket.attention === undefined)
                return false;
            const card = this.decisions.get(ticketCardId(ticket.id, ticket.attention.question));
            const decision = card?.decided, target = card?.observerBinding?.target;
            // A delegate's answer (#1248) is a person-level answer like the owner's; the host's and the observer's are not.
            if (decision?.triggerId === undefined || (decision.by !== undefined && decision.by !== 'delegate'))
                return false;
            if (this.store.triggers.get(decision.triggerId)?.human !== true)
                return false;
            if (!ticket.inputs.some(input => input.kind === 'trigger' && input.triggerId === decision.triggerId))
                return false;
            if (target?.kind === 'ticket-answer')
                return target.ticketId === ticket.id && target.questionVersion === ticket.attention.id;
            // #1013: legacy pre-#1018 decided ticket cards carry no observerBinding; consume the lingering attention only when
            // the owner's decided trigger landed at or after the latest report that raised this question.
            const latestReportAt = ticket.assignments.findLast(a => a.report !== undefined)?.report?.at;
            return target === undefined && (latestReportAt === undefined || Date.parse(decision.at) >= Date.parse(latestReportAt));
        };
        // Zero-clone id scan (#1164): keep idle passes free of full-store structuredClone and persist.
        const ids = this.store.tickets.idsWhere(answered);
        if (ids.length === 0)
            return;
        this.store.atomic(() => {
            for (const id of ids) {
                const ticket = this.store.tickets.get(id);
                if (ticket === undefined || ticket.attention === undefined || !answered(ticket))
                    continue;
                this.consumeAnsweredQuestion(ticket, ticket.attention.id);
            }
        });
        this.questionTick();
    }
    /** One pass, timed (#1164): a slow one is logged. What the pass does is {@link runPass}; what one that failed left is the next one's. */
    pass() {
        unattended(this.d.logger, 'superagent: the pass', () => { this.store.meter.timePass(() => { this.runPass(); }, line => { this.d.logger.warn('superagent: %s', line); }); });
    }
    runPass() {
        if (this.store.loadError !== undefined)
            return;
        try {
            this.withdrawPartSenderCards();
        }
        catch (error) {
            this.d.logger.warn('superagent: part sender cards not taken back: %s', String(error));
        }
        try {
            this.reconcileAnsweredQuestions();
        }
        catch (error) {
            this.d.logger.warn('superagent: answered questions not reconciled: %s', String(error));
        }
        for (const card of this.decisions.observerHistory())
            this.advanceObserverDecision(card);
        try {
            this.outbound.flushNarrowNotes();
        }
        catch {
            this.d.logger.warn('superagent: original recovery result note remains pending');
        }
        try {
            this.outbound.flushOutboundNotes();
        }
        catch (error) {
            this.d.logger.warn('superagent: outbound answer notes remain owed: %s', String(error));
        }
        try {
            this.readMcpTools();
        }
        catch (error) {
            this.d.logger.warn('superagent: team MCP check failed: %s', String(error));
        }
        try {
            this.engine.evaluateDue();
        }
        catch (error) {
            this.d.logger.warn('superagent: evaluation pass failed: %s', String(error));
        }
        this.settleReleasedParts();
        this.flushCandidates();
        this.flushOutbox();
        this.settleSplits();
        try {
            this.recoverDeliveries();
        }
        catch {
            this.d.logger.warn('superagent: delivery ledger reconciliation remains pending');
        }
        try {
            this.admitChildren();
        }
        catch (error) {
            this.d.logger.warn('superagent: child teams not checked yet: %s', String(error));
        }
        try {
            this.a2a.syncDeclarations();
        }
        catch (error) {
            this.d.logger.warn('superagent: declarations not synced yet: %s', String(error));
        }
        try {
            this.named.tick();
        }
        catch (error) {
            this.d.logger.warn('superagent: named dispatch pass failed: %s', String(error));
        }
        try {
            this.ackCredentialCards();
        }
        catch (error) {
            this.d.logger.warn('superagent: credential card timeout pass failed: %s', String(error));
        }
        // Upstream: evaluation, dispatch and outbound delivery hold while paused.
        if (this.settingsValue.paused)
            return;
        try {
            this.autoApproveCards();
        }
        catch (error) {
            this.d.logger.warn('superagent: automatic approval pass failed: %s', String(error));
        }
        this.executor.tick();
        this.prs.tick();
        this.issues.tick();
        this.receipts.tick();
        if (this.receiptEndedWorkbenchRequests())
            this.flushOutbox();
        this.progress.tick();
        this.trimBoundedSets();
    }
    /**
     * Whether `task` is an A2A request a still-open ticket was accepted from and no member report on the ticket is ready yet
     * (the A2A Source then sends a reply on it as a follow-up and keeps the formal receipt for the result).
     */
    resultPending(ticketId, task) {
        // S3: a part never sends the request's formal receipt; only its parent's end does.
        if (this.splits.parentOf(ticketId) !== undefined)
            return true;
        const ticket = this.store.tickets.get(ticketId);
        if (ticket === undefined || ticket.ended)
            return false;
        const fromTask = ticket.origin.triggerIds.some(id => this.store.triggers.get(id)?.channel?.address?.task === task);
        // A ticket that follows a pull request has its outcome when that ends; `ready` only hands it to a person.
        const following = (ticket.follows ?? []).some(f => !f.closed);
        return fromTask && (following || !ticket.assignments.some(a => a.report?.state === 'ready'));
    }
    flushCandidates() {
        const router = this.settingsValue.router;
        // #739 review R1: a candidate card names the team's kb scope, which waits on the ygl-trees version read; and the team
        // memory, whose server comes up last while the router is loaded.
        if (router === undefined || this.settingsValue.paused || !this.yglReady() || this.d.waking?.(router) === true)
            return;
        for (const [evalId, entry] of this.candidates) {
            if (entry.delivered || entry.candidate.triggers.some(t => this.splits.cleanupTrigger(t.id)))
                continue;
            const open = this.store.tickets.open();
            const requeued = new Set(entry.candidate.triggers.filter(t => this.store.triggers.disposition(t.id)?.requeued === true).map(t => t.id));
            if (!this.d.deliverToSession(router, candidateCard(entry.candidate, this.settingsValue, open, requeued, [...this.teamCardLines(), ...this.named.cardLines(entry.candidate.triggers.map(t => t.id)), ...this.yglRouterLines(router), ...this.promptCardLines('communication')], { a2aRoot: this.d.hasTool?.(router, A2A_ROOT_TOOL_NAME) === true }), undefined, { again: true }))
                return;
            entry.delivered = true;
            try {
                this.engine.candidateDelivered(evalId);
            }
            catch (error) {
                this.d.logger.warn('superagent: candidate %s delivered but not recorded: %s', evalId, String(error));
            }
        }
    }
    /**
     * A refusal at the team's edge, by its rule: an A2A route to or from a role session, a role session's tool call outside
     * its list, a host-to-host request whose signer is not the pinned key. Counted for this process (the acceptance and the
     * workbench read them); the latest ones are kept with who and what.
     */
    /**
     * A tool call named an id that does not exist. It stays refused and nothing changes; it is counted, and the text names
     * what is waiting so the caller can retry. A long id is easy to miscopy, and "unknown" alone left the router repeating it.
     */
    wrongId(kind, given) {
        this.noteRefusal('superagent-wrong-id', { target: given });
        const open = kind === 'trigger'
            ? [...new Set([...this.candidates.values()].flatMap(entry => entry.candidate.triggers.map(t => t.id)))]
            : this.store.tickets.open().map(t => t.id);
        const lead = `No ${kind} has the id ${given}, and nothing was changed.`;
        if (open.length === 0)
            return `${lead} Nothing is open for you now.`;
        const distance = (id) => id.length !== given.length ? Number.MAX_SAFE_INTEGER : [...id].filter((c, n) => c !== given[n]).length;
        const closest = [...open].sort((a, b) => distance(a) - distance(b))[0];
        const near = distance(closest) <= 4 ? ` Closest: ${closest}.` : '';
        return `${lead}${near} Open ${kind}s: ${open.slice(0, 20).join(', ')}. Copy the id exactly from this list or the card.`;
    }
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
    auditCall(session, role, tool, args, opts) {
        // #909 §2.3 B2: resolve canonical action identity for root `a2a` calls so verdict, dedup, audit log, and persisted card binding target the exact capability (never root `a2a`).
        const resolvedRoot = tool === A2A_ROOT_TOOL_NAME ? resolveActionIdentity({ transportName: A2A_ROOT_TOOL_NAME, rawInput: args }) : undefined;
        const auditedTool = resolvedRoot !== undefined
            ? (resolvedRoot.identity.kind === 'action' && resolvedRoot.entry !== undefined ? resolvedRoot.entry.capabilityId : A2A_ROOT_TOOL_NAME)
            : tool;
        const auditedArgs = resolvedRoot !== undefined && resolvedRoot.parsed !== undefined && resolvedRoot.parsed.ok && resolvedRoot.parsed.kind === 'action' ? resolvedRoot.parsed.params : args;
        const { kinds, card: cardKinds, paths, overCap, nested } = credentialVerdict(auditedTool, auditedArgs, { ownYglHome: this.d.yglHome ?? teamYglHome() });
        // #1474: a call id is the model provider's and can come again; a new program under it starts with no cover.
        if (tool === 'run_code' && opts?.rootRef === undefined && opts?.traceRef !== undefined)
            this.credentialRootCard.delete(`${session}|${opts.traceRef}`);
        if (kinds.length === 0)
            return kinds;
        const at = this.now(), nowMs = Date.parse(at);
        const teamRef = this.d.decisionTeamId || 'primary';
        const credentialBinding = resolvedRoot !== undefined
            ? credentialBindingFromIdentity({ identity: resolvedRoot.identity, teamRef, authoritySession: session, executorSession: opts?.executorSession ?? session, traceRef: opts?.traceRef ?? `cred:${session}:${at}` })
            : credentialBindingFromIdentity({ nativeToolName: auditedTool, teamRef, authoritySession: session, executorSession: opts?.executorSession ?? session, traceRef: opts?.traceRef ?? `cred:${session}:${at}` });
        // #1296: the repeat key names the protected paths, or else this very call by digest; never a token value.
        const target = credentialTargetDigest(auditedArgs, cardKinds, paths);
        const repeatKey = `${session}|${auditedTool}|${[...cardKinds].sort().join(',')}|${target}`;
        const preview = overCap ? overCapPreview(auditedTool, auditedArgs) : redactedPreview(auditedArgs);
        const raiseKinds = [];
        const pathlessKinds = [];
        let dedupedCard;
        let repeatCount;
        let repeatLastAt;
        // What an earlier「知道了」covers is the reading of a place, not sending it somewhere: a call that reads a protected file or
        // another session's credentials and also sends outward is not held back by a window or a gap, and not merged onto a decided
        // card. A request that only carries a header is not that: the header is what it uses, and the same call is merged as before.
        // A credential source's own card is the one exception (#1474, below): its words name the source and the place, so a
        // decision on it covers sending that source to that place in request headers.
        const outbound = !overCap && cardKinds.some(kind => kind !== 'authorization-header') && sendsProtected(auditedTool, auditedArgs);
        const outKey = outbound ? `${session}|out|${credentialCallDigest(auditedArgs)}` : undefined;
        const cooldownKey = outKey ?? repeatKey;
        // #1474: a call a program dispatches is that program's own access when the program spells out the command or file it
        // names (see programLiterals) and the program's call raised or joined a card for the same kinds (the same paths where
        // that card named any). A call that sends goes only onto a card that sent and is still open: what a decision covers,
        // the owner's or the timeout's, is the reading of a place, as above. Such a call is put on that card in its own preview
        // (withProgramCall), so the card shows what it ran or opened, and counts once with it: no card, no tally, no dedup entry
        // of its own. A「停掉」on that card or on this call's own key raises as before, and so does a card that is gone, a card
        // whose list is full and does not have this call, or the card a session's accesses go to at the card limit (that card
        // counts every access as its own; see credentialFullCard).
        const root = opts?.rootRef !== undefined ? this.credentialRootCard.get(`${session}|${opts.rootRef}`) : undefined;
        const named = root !== undefined ? callTarget(auditedTool, auditedArgs) : undefined;
        if (root !== undefined && named !== undefined && nowMs - root.at < CREDENTIAL_ROOT_KEPT_MS && root.literals.includes(named) && !overCap && cardKinds.length > 0
            && (!outbound || (root.outbound && this.decisions.get(root.card)?.decided === undefined)) && cardKinds.every(kind => rootCovers(root, kind, paths?.[kind]))
            && this.credentialChoice(root.card) !== CREDENTIAL_STOP && this.credentialChoice(this.credentialRepeat.get(repeatKey)?.card) !== CREDENTIAL_STOP
            && !this.isCredentialFullCard(root.card)
            && this.decisions.noteInside(root.card, { at, tool: auditedTool, kinds: [...cardKinds], preview, root: opts.rootRef }, reason => withProgramCall(reason, `${auditedTool} ${preview}`), error => { this.d.logger.warn('superagent: credential card %s: a call of program %s not kept: %s', root.card, opts.rootRef, String(error)); })) {
            this.credentialHits.push({ at, session, role, tool: auditedTool, kinds, preview, dedupedCard: root.card, root: opts.rootRef });
            if (this.credentialHits.length > CREDENTIAL_HITS_KEPT)
                this.credentialHits.splice(0, this.credentialHits.length - CREDENTIAL_HITS_KEPT);
            this.d.logger.info('superagent: credential-access audit (inside %s, card %s): %s (%s) %s touched %s', opts.rootRef, root.card, session, role, auditedTool, cardKinds.join(','));
            return kinds;
        }
        // #1474: a credential read into a variable that goes only into the headers of requests to one place (credentialSource: a
        // shell command of one exact shape) counts on the card the same source and place raised in this session, for a day from
        // that card's raise, when it touches no kind that card's access did not: the card open, or closed as「知道了」by the
        // owner in person or on the timeout (sourceCardTakes). That card's words name the source and the place. A card decided
        // otherwise, gone, withdrawn, superseded or full, or a day past its raise: judged as below, and a card raised then is the
        // source's card. A「停掉」on this call's own key raises as before, as it does for a program's call (review of #1511, S2).
        const source = overCap || cardKinds.length === 0 ? undefined : credentialSource(auditedTool, auditedArgs);
        const sourceKey = source !== undefined ? `${session}|${source.source}|${source.to}` : undefined;
        const sourced = sourceKey !== undefined ? this.credentialSourceCard.get(sourceKey) : undefined;
        if (sourced !== undefined && nowMs - sourced.at < CREDENTIAL_DEDUP_WINDOW_MS && cardKinds.every(kind => sourced.kinds.includes(kind)) && this.sourceCardTakes(sourced.card)
            && this.credentialChoice(this.credentialRepeat.get(repeatKey)?.card) !== CREDENTIAL_STOP) {
            let count = 0;
            try {
                // The card's last line shows the latest access it took (masked); the write waits, so a burst is one write.
                count = this.decisions.noteRepeat(sourced.card, { at, tool: auditedTool, kinds: [...cardKinds], preview }, c => `${(c.reason ?? '').replace(/\n已重复 \d+ 次；[^\n]*$/, '')}\n已重复 ${c.count - 1} 次；最近一次 ${c.lastAt}：${preview.replace(/\s+/g, ' ').slice(0, 200)}`, error => { this.d.logger.warn('superagent: credential card %s: source tally not written: %s', sourced.card, String(error)); });
            }
            catch (error) {
                // The card's words were not kept: the access is judged as below.
                this.d.logger.warn('superagent: credential card %s: source tally not kept: %s', sourced.card, String(error));
            }
            if (count > 0) {
                this.credentialHits.push({ at, session, role, tool: auditedTool, kinds, preview, dedupedCard: sourced.card, count, lastAt: at });
                if (this.credentialHits.length > CREDENTIAL_HITS_KEPT)
                    this.credentialHits.splice(0, this.credentialHits.length - CREDENTIAL_HITS_KEPT);
                this.d.logger.info('superagent: credential-access audit (deduped source, card %s): %s (%s) %s touched %s', sourced.card, session, role, auditedTool, cardKinds.join(','));
                return kinds;
            }
        }
        if (outKey !== undefined) {
            const prev = this.credentialOutCard.get(outKey);
            if (prev === undefined || nowMs - prev.at >= CREDENTIAL_CARD_GAP_MS)
                raiseKinds.push(...cardKinds);
            else
                dedupedCard = prev.card;
        }
        for (const kind of outbound ? [] : cardKinds) {
            const kindPaths = paths?.[kind];
            if (kindPaths === undefined || kindPaths.length === 0) {
                pathlessKinds.push(kind);
                continue;
            }
            let fresh = false;
            for (const path of kindPaths) {
                const prev = this.credentialPathCard.get(`${session}|${kind}|${path}`);
                if (prev === undefined || nowMs - prev.at >= CREDENTIAL_PATH_CARD_GAP_MS)
                    fresh = true;
                else if (dedupedCard === undefined && prev.card !== undefined)
                    dedupedCard = prev.card;
            }
            if (fresh)
                raiseKinds.push(kind);
        }
        if (!outbound && pathlessKinds.length > 0) {
            const pathlessKey = `${session}|${pathlessKinds.join(',')}`;
            const last = this.credentialCardAt.get(pathlessKey);
            if (last === undefined || nowMs - last >= CREDENTIAL_CARD_GAP_MS)
                raiseKinds.push(...pathlessKinds);
        }
        // #1296: a「知道了」on this very key merges the repeat into that card for a day. It wins over the gaps above — the
        // same access decided「知道了」should tally, not raise again — and a「停掉」drops the entry so nothing is suppressed.
        // Only a card the owner actually decided「知道了」merges repeats; a card still waiting leaves the 10-minute gaps alone.
        const repeat = outbound ? undefined : this.credentialRepeat.get(repeatKey);
        const prior = repeat !== undefined ? this.decisions.get(repeat.card) : undefined;
        const priorChoice = prior?.decided !== undefined && prior.decided.option !== undefined ? prior.options[prior.decided.option] : undefined;
        if (priorChoice === CREDENTIAL_STOP) {
            this.credentialRepeat.delete(repeatKey);
            this.credentialRemindCooldown.delete(cooldownKey);
            this.credentialStop.delete(repeatKey);
            this.credentialStop.add(repeatKey);
            while (this.credentialStop.size > CREDENTIAL_DEDUP_MAX)
                this.credentialStop.delete(this.credentialStop.keys().next().value);
            // A stopped session is not suppressed: the same key raises a new card at once, gaps notwithstanding.
            for (const k of cardKinds)
                if (!raiseKinds.includes(k))
                    raiseKinds.push(k);
        }
        else if (priorChoice === '知道了' && nowMs - Date.parse(prior.decided.at) < CREDENTIAL_DEDUP_WINDOW_MS) {
            const count = this.decisions.noteRepeat(repeat.card, { at, tool: auditedTool, kinds: [...cardKinds], preview }, c => `${(c.reason ?? '').replace(/\n已重复 \d+ 次；[^\n]*$/, '')}\n已重复 ${c.count - 1} 次；最近一次 ${c.lastAt}（同会话、同工具、同类别、同目标，24 小时内合并在本卡下）`);
            if (count > 0) {
                this.pruneCredentialDedup(nowMs);
                this.setBoundedMap(this.credentialRepeat, repeatKey, { card: repeat.card, at: nowMs }, CREDENTIAL_DEDUP_MAX);
                dedupedCard = repeat.card;
                repeatCount = count;
                repeatLastAt = at;
                // The key is covered by the decided card: nothing here raises, whatever the 10-minute gaps said.
                raiseKinds.length = 0;
            }
        }
        // #990: independent reminder cooldown — even when the key has been evicted from credentialOutCard / credentialPathCard /
        // credentialRepeat / credentialCardAt, the same event reminds at most once per CREDENTIAL_REMIND_COOLDOWN_MS
        // (unless explicitly bypassed by a 「停掉」 decision above).
        if (raiseKinds.length > 0 && priorChoice !== CREDENTIAL_STOP) {
            const cooled = this.credentialRemindCooldown.get(cooldownKey);
            if (cooled !== undefined && nowMs - cooled.at < CREDENTIAL_REMIND_COOLDOWN_MS) {
                // Keep original window start `cooled.at` so the cooldown never slides forever; refresh position so churn cannot evict it.
                this.setBoundedMap(this.credentialRemindCooldown, cooldownKey, cooled, CREDENTIAL_REMIND_GUARD_MAX);
                if (dedupedCard === undefined)
                    dedupedCard = cooled.card;
                raiseKinds.length = 0;
            }
        }
        let card;
        let full;
        if (raiseKinds.length > 0) {
            const who = this.displayName(session);
            const what = raiseKinds.map(kind => CREDENTIAL_KIND_TEXT[kind]).join('、');
            // #1474: the card a source raises says what its「知道了」covers, and while (review of #1511, B3; r3, N4).
            const sourceNote = source === undefined ? '' : `\n凭据来源：${source.label}；去处：${source.to}。同会话自本卡起 24 小时内，同一来源只放进请求头、发往同一去处、不涉及别的类别的访问，在本卡开着、属主本人选了「知道了」或本卡超时自动关时都记在本卡，「知道了」也包括这些访问。`;
            const out = this.decisions.propose({ source: 'health', by: `credential:${session}`, question: `${who} 的 ${auditedTool} 调用${overCap ? '过长未分析' : `触及${what}${outbound ? '，并带有向外发送的动作' : ''}`}（${at}）`, reason: `${nested ? '包装程序从字符串里切出的命令无法逐段分析（层数超过分析上限，或引号已无法还原），按全部命中记录。' : overCap ? `超过分析长度上限（${ANALYSIS_CAP} 字符），未逐段分析，按全部命中记录。` : ''}宿主只记录不拦截；命令预览（已遮蔽）：${preview}${sourceNote}`, at,
                observerTarget: { kind: 'credential-ack', supervised: session, optionIndex: 0, preview },
                credentialBinding,
                spec: { level: 'P1', options: ['知道了', CREDENTIAL_STOP, CREDENTIAL_BLOCK], recommended: '知道了' } });
            // #990: sweep expired/dead dedup entries before inserting new keys so active entries are never evicted ahead of stale ones.
            this.pruneCredentialDedup(nowMs);
            if (out.ok) {
                card = out.id;
                this.setBoundedMap(this.credentialRemindCooldown, cooldownKey, { at: nowMs, card }, CREDENTIAL_REMIND_GUARD_MAX);
                if (outKey !== undefined) {
                    this.setBoundedMap(this.credentialOutCard, outKey, { at: nowMs, card }, CREDENTIAL_DEDUP_MAX);
                }
                if (this.credentialStop.has(repeatKey))
                    this.credentialStop.delete(repeatKey);
                this.setBoundedMap(this.credentialRepeat, repeatKey, { card, at: nowMs }, CREDENTIAL_DEDUP_MAX);
                if (pathlessKinds.length > 0 && pathlessKinds.some(k => raiseKinds.includes(k))) {
                    this.setBoundedMap(this.credentialCardAt, `${session}|${pathlessKinds.join(',')}`, nowMs, CREDENTIAL_DEDUP_MAX);
                }
                // #1474: a source's card takes that source's accesses only; another access of the same file is judged on its own. A card
                // asked the same words in the same instant is that earlier card, which names its own source, if any (review of #1511, S1).
                const sourceCard = sourceKey !== undefined && !('reused' in out && out.reused === true);
                if (sourceCard)
                    this.setBoundedMap(this.credentialSourceCard, sourceKey, { at: nowMs, card, kinds: [...cardKinds] }, CREDENTIAL_DEDUP_MAX);
                for (const kind of sourceCard ? [] : raiseKinds) {
                    const kindPaths = paths?.[kind];
                    if (kindPaths === undefined)
                        continue;
                    for (const path of kindPaths)
                        this.setBoundedMap(this.credentialPathCard, `${session}|${kind}|${path}`, { at: nowMs, card }, CREDENTIAL_DEDUP_MAX);
                }
            }
            else if (out.code === 'too-many-open') {
                // No dedup key is set: once there is room again, the same access gets a card of its own.
                full = this.credentialFullCard(session, who, { at, tool: auditedTool, kinds: cardKinds, preview });
                if (full !== undefined)
                    dedupedCard = full;
            }
        }
        // Supply a tally for an already-suppressed, exact-key repeat of an open card.
        // This runs after the complete decision to raise a card, including overflow handling.
        // Require the existing audit correlation to agree with the exact key. A stale or conflicting card reference
        // must never cause an access to be attributed to a different card.
        if (raiseKinds.length === 0 && !outbound && !overCap && repeatCount === undefined && repeat !== undefined && (dedupedCard === undefined || dedupedCard === repeat.card)) {
            const existing = this.decisions.get(repeat.card);
            // noteRepeat does not check the card's state or provenance.
            if (existing !== undefined && existing.source === 'health' && existing.by === `credential:${session}` && existing.decided === undefined && existing.withdrawn === undefined && existing.supersededBy === undefined) {
                try {
                    const count = this.decisions.noteRepeat(existing.id, { at, tool: auditedTool, kinds: [...cardKinds], preview }, c => `${(c.reason ?? '').replace(/\n已重复 \d+ 次；[^\n]*$/, '')}\n已重复 ${c.count - 1} 次；最近一次 ${c.lastAt}（按既有去重规则关联本卡）`);
                    if (count > 0) {
                        dedupedCard = existing.id;
                        repeatCount = count;
                        repeatLastAt = at;
                    }
                }
                catch (error) {
                    this.d.logger.warn('superagent: credential card %s: repeat tally not kept: %s', existing.id, String(error));
                }
            }
        }
        const deduped = card === undefined && cardKinds.length > 0 && dedupedCard !== undefined;
        this.credentialHits.push({ at, session, role, tool: auditedTool, kinds, preview, ...(card !== undefined ? { card } : {}), ...(deduped ? { dedupedCard, ...(repeatCount !== undefined ? { count: repeatCount, lastAt: repeatLastAt } : {}) } : {}), ...(cardKinds.length === 0 ? { recordOnly: true } : {}) });
        if (this.credentialHits.length > CREDENTIAL_HITS_KEPT)
            this.credentialHits.splice(0, this.credentialHits.length - CREDENTIAL_HITS_KEPT);
        if (card !== undefined)
            this.d.logger.warn('superagent: credential-access audit: %s (%s) %s touched %s', session, role, auditedTool, raiseKinds.join(','));
        else if (full !== undefined)
            this.d.logger.warn('superagent: credential-access audit (open cards full, card %s): %s (%s) %s touched %s', full, session, role, auditedTool, cardKinds.join(','));
        else if (deduped)
            this.d.logger.info('superagent: credential-access audit (deduped 24h, card %s): %s (%s) %s touched %s', dedupedCard, session, role, auditedTool, cardKinds.join(','));
        else if (cardKinds.length > 0)
            this.d.logger.warn('superagent: credential-access audit: %s (%s) %s touched %s', session, role, auditedTool, cardKinds.join(','));
        else
            this.d.logger.info('superagent: credential-access audit (record only): %s (%s) %s mentioned %s', session, role, auditedTool, kinds.join(','));
        // #1474: what this program's card covers, for the calls the program dispatches (they carry this call's id as their root).
        const covering = card ?? dedupedCard;
        const literals = tool === 'run_code' && opts?.rootRef === undefined && opts?.traceRef !== undefined && !overCap && cardKinds.length > 0 && covering !== undefined ? programLiterals(auditedArgs) : [];
        if (literals.length > 0) {
            this.setBoundedMap(this.credentialRootCard, `${session}|${opts.traceRef}`, { card: covering, kinds: [...cardKinds], ...(paths !== undefined ? { paths } : {}), outbound, literals, at: nowMs }, CREDENTIAL_DEDUP_MAX);
        }
        return kinds;
    }
    /**
     * #1474: whether a credential source's card still takes that source's accesses: it is there, neither withdrawn nor
     * superseded nor the full card, and open or closed as「知道了」, by the owner in person or by the host on the timeout. An
     * observer's or a delegate's「知道了」is not the owner's and takes nothing more: what the card takes is in its words, and
     * an observer is shown its question, options and preview, not its words (review of #1511, S1).
     */
    sourceCardTakes(id) {
        const card = this.decisions.get(id);
        if (card === undefined || card.withdrawn !== undefined || card.supersededBy !== undefined || card.by.startsWith(CREDENTIAL_FULL_BY))
            return false;
        return card.decided === undefined || (card.decided.by === undefined && this.credentialChoice(id) === '知道了') || hostAcknowledged(card);
    }
    /** The option the owner chose on a card, once it is decided. */
    credentialChoice(id) {
        const decided = id !== undefined ? this.decisions.get(id) : undefined;
        return decided?.decided?.option !== undefined ? decided.options[decided.decided.option] : undefined;
    }
    /** Refresh insertion order on write so eviction drops the least-recently-written entry first (按最近写入淘汰). */
    setBoundedMap(map, key, value, max) {
        map.delete(key);
        map.set(key, value);
        while (map.size > max)
            map.delete(map.keys().next().value);
    }
    /**
     * #990: sweep provably-dead entries from the in-memory credential-audit dedup collections and enforce
     * {@link CREDENTIAL_DEDUP_MAX} (and {@link CREDENTIAL_REMIND_GUARD_MAX} on the separate cooldown map) by
     * least-recently-written order (按最近写入淘汰) so long-running member sessions stay bounded without losing active
     * dedup windows or user-visible history.
     */
    pruneCredentialDedup(nowMs) {
        for (const [k, entry] of this.credentialOutCard) {
            if (nowMs - entry.at >= CREDENTIAL_CARD_GAP_MS)
                this.credentialOutCard.delete(k);
        }
        while (this.credentialOutCard.size > CREDENTIAL_DEDUP_MAX)
            this.credentialOutCard.delete(this.credentialOutCard.keys().next().value);
        for (const [k, entry] of this.credentialRemindCooldown) {
            if (nowMs - entry.at >= CREDENTIAL_REMIND_COOLDOWN_MS)
                this.credentialRemindCooldown.delete(k);
        }
        while (this.credentialRemindCooldown.size > CREDENTIAL_REMIND_GUARD_MAX)
            this.credentialRemindCooldown.delete(this.credentialRemindCooldown.keys().next().value);
        for (const [k, t] of this.credentialCardAt) {
            if (nowMs - t >= CREDENTIAL_CARD_GAP_MS)
                this.credentialCardAt.delete(k);
        }
        while (this.credentialCardAt.size > CREDENTIAL_DEDUP_MAX)
            this.credentialCardAt.delete(this.credentialCardAt.keys().next().value);
        for (const [k, entry] of this.credentialPathCard) {
            if (nowMs - entry.at >= CREDENTIAL_PATH_CARD_GAP_MS)
                this.credentialPathCard.delete(k);
        }
        while (this.credentialPathCard.size > CREDENTIAL_DEDUP_MAX)
            this.credentialPathCard.delete(this.credentialPathCard.keys().next().value);
        for (const [k, entry] of this.credentialRepeat) {
            const prior = this.decisions.get(entry.card);
            if (prior === undefined) {
                this.credentialRepeat.delete(k);
                continue;
            }
            if (prior.decided === undefined) {
                if (prior.withdrawn !== undefined || prior.supersededBy !== undefined)
                    this.credentialRepeat.delete(k);
                continue;
            }
            const choice = prior.decided.option !== undefined ? prior.options[prior.decided.option] : undefined;
            if (choice === '知道了') {
                const decidedAt = Date.parse(prior.decided.at);
                if (!Number.isFinite(decidedAt) || nowMs - decidedAt >= CREDENTIAL_DEDUP_WINDOW_MS)
                    this.credentialRepeat.delete(k);
            }
            else if (choice === CREDENTIAL_STOP) {
                if (nowMs - entry.at >= CREDENTIAL_PATH_CARD_GAP_MS)
                    this.credentialRepeat.delete(k);
            }
            else {
                this.credentialRepeat.delete(k);
            }
        }
        while (this.credentialRepeat.size > CREDENTIAL_DEDUP_MAX)
            this.credentialRepeat.delete(this.credentialRepeat.keys().next().value);
        while (this.credentialStop.size > CREDENTIAL_DEDUP_MAX)
            this.credentialStop.delete(this.credentialStop.keys().next().value);
        for (const [k, entry] of this.credentialRootCard) {
            if (nowMs - entry.at >= CREDENTIAL_ROOT_KEPT_MS)
                this.credentialRootCard.delete(k);
        }
        for (const [k, entry] of this.credentialSourceCard) {
            if (nowMs - entry.at >= CREDENTIAL_DEDUP_WINDOW_MS || this.decisions.get(entry.card) === undefined)
                this.credentialSourceCard.delete(k);
        }
    }
    /**
     * The one card that stands for a session's accesses while its open credential cards are at the limit, found by the
     * session and not by its words, and keeping those accesses. A level above the others, the browser owner's alone to
     * decide: it is neither closed on the timeout nor answered by an observer or a delegate.
     */
    credentialFullCard(session, who, access) {
        const by = `${CREDENTIAL_FULL_BY}${session}`;
        const words = (count) => `这个会话的未决凭据访问卡已到上限（${OPEN_CARDS_MAX} 张），之后本该出卡的访问不再逐条出卡，记在这一张下：已记 ${count} 条，随卡保存最近 ${ACCESSES_KEPT} 条。宿主只记录不拦截；最近一条的命令预览（已遮蔽）：${access.preview}`;
        let id = this.decisions.open().find(card => card.source === 'health' && card.by === by)?.id;
        if (id === undefined) {
            const out = this.decisions.propose({ source: 'health', by, question: `${who} 的未决凭据访问卡已满，期间仍有凭据访问`, reason: words(1), at: access.at,
                spec: { level: 'P0', options: ['知道了', CREDENTIAL_STOP], recommended: '知道了' } });
            if (!out.ok)
                return undefined;
            id = out.id;
        }
        const lost = (error) => { this.d.logger.warn('superagent: credential card %s: access not kept: %s', id, String(error)); };
        try {
            this.decisions.recordAccess(id, access, words, lost);
        }
        catch (error) {
            lost(error);
        }
        return id;
    }
    /** Whether this is a credential summary card: the decision face then takes the browser owner's proof alone. */
    isCredentialFullCard(id) { const card = this.decisions.get(id); return card !== undefined && isCredentialSummary(card); }
    /**
     * Ticket 4351d67f: what the owner's own choice on a credential-access card does. 「停掉这个会话的工单」 stops each open
     * ticket that session holds and files it back to the router to give to another member; 「在团队设置里禁用这个工具」
     * adds the tool that touched the credentials to the team's blockedTools. Nothing here runs on a timeout or for an agent.
     */
    /** Ticket 269f287e: whether the owner took this ticket's work off this member on a credential-access card. */
    excludedFrom(ticketId, member) { return this.credentialExcluded(ticketId).includes(member); }
    /**
     * Ticket 269f287e: whether a ticket is this session's to stop. Its binding decides when it has one (the named record can
     * still name a session the work never went to); a ticket not bound yet is the session's when it is named to it.
     */
    heldBy(ticketId, session) {
        const bound = this.executor.list().filter(b => b.ticketId === ticketId);
        return bound.length > 0 ? bound.some(b => b.member === session) : this.executor.memberOfTicket(ticketId)?.member === session;
    }
    /** #825 review: the sessions a ticket must not go to: those a credential card took the same work off. */
    credentialExcluded(ticketId) {
        // #825 re-review: a split child is accepted from a new trigger, so walk up to every parent it was split from.
        const out = new Set();
        for (let id = ticketId, depth = 0; id !== undefined && depth < 16; id = this.splits.parentOf(id), depth++) {
            const ticket = this.store.tickets.get(id);
            const decision = ticket === undefined ? undefined : this.store.decisions.get(ticket.decisionId);
            for (const trigger of decision?.triggerIds ?? []) {
                const session = this.credentialExclusions.get(trigger);
                if (session !== undefined)
                    out.add(session);
            }
        }
        return [...out];
    }
    credentialAction(cardId, session, question, chosen) {
        const who = this.displayName(session);
        if (chosen === CREDENTIAL_STOP) {
            const stopped = [], refiled = [], failed = [];
            for (const ticket of this.store.tickets.list()) {
                if (ticket.ended !== undefined || !this.heldBy(ticket.id, session))
                    continue;
                try {
                    this.engine.stopTicket(ticket.id, `属主在凭据访问审计卡上停掉了 ${who} 的工单`);
                }
                catch (error) {
                    failed.push(ticket.id);
                    this.d.logger.warn('superagent: credential card %s: ticket %s not stopped: %s', cardId, ticket.id, String(error));
                    continue;
                }
                stopped.push(ticket.id);
                const scope = ticket.mandate.scope;
                // #825 review: the host files this on the owner's card decision; the original scope is quoted with its source, never
                // restated as the owner's own words (it may come from GitHub or a member).
                const origin = `${ticket.mandate.actor.source}/${ticket.mandate.actor.id}`;
                const quoted = scope.split('\n').map(line => `> ${line}`).join('\n');
                const filed = this.request(clip(`[凭据访问审计] 宿主按属主在凭据访问审计卡上的决定，把 ${who} 手上的工单「${ticket.title}」交还总工，请交给别的成员重做（宿主不会再派给 ${who}）。${scope !== '' ? `\n下面是原工单的范围，原样引自其原授权来源 ${origin}，不是属主的新指示：\n${quoted}` : ''}`, 4_000));
                if (filed.ok) {
                    refiled.push(filed.triggerId);
                    this.credentialExclusions.set(filed.triggerId, session);
                    for (const old of [...this.credentialExclusions.keys()].slice(0, Math.max(0, this.credentialExclusions.size - 500)))
                        this.credentialExclusions.delete(old);
                    const temporary = `${this.exclusionsPath}.tmp-${randomUUID()}`;
                    try {
                        writeFileSync(temporary, JSON.stringify(Object.fromEntries(this.credentialExclusions)), { mode: 0o600 });
                        renameSync(temporary, this.exclusionsPath);
                    }
                    catch (error) {
                        rmSync(temporary, { force: true });
                        this.d.logger.warn('superagent: credential exclusions not saved: %s', String(error));
                    }
                }
                else
                    this.d.logger.warn('superagent: credential card %s: ticket %s stopped but not filed back: %s', cardId, ticket.id, filed.error);
            }
            this.d.logger.info('superagent: credential card %s: owner stopped %d ticket(s) of %s', cardId, stopped.length, session);
            return { action: 'stop-tickets', session, stopped, refiled, ...(failed.length > 0 ? { failed } : {}) };
        }
        // #909 §2.3 B2: resolve block target strictly from persisted host-owned credentialBinding (or exact unambiguous legacy card),
        // never trusting forged display text and never blocking root `a2a` or `run_code`.
        const card = this.decisions.get(cardId);
        const teamRef = this.d.decisionTeamId || 'primary';
        let resolution;
        let reportedTool;
        if (card?.credentialBinding !== undefined) {
            reportedTool = card.credentialBinding.targetId;
            resolution = resolveCredentialBlockTarget({ expectedTeamRef: teamRef, binding: card.credentialBinding, role: 'member' });
            // #1474: a program's card also stands for the calls programs dispatched that were counted with it (the calls it
            // lists), kept on the card with their program's call as their root; another program can join the card. A program is
            // never blocked; when one tool made every one of those calls, some of them in the program that raised the card (the
            // card's traceRef), that tool is the one to block.
            const programRef = card.credentialBinding.traceRef;
            if (!resolution.ok && resolution.code === 'ambiguous-target' && card.credentialBinding.teamRef === teamRef) {
                const folded = (card.accesses ?? []).filter(access => access.root !== undefined);
                const tools = [...new Set(folded.map(access => access.tool))];
                if (tools.length === 1 && folded.some(access => access.root === programRef)) {
                    reportedTool = tools[0];
                    resolution = resolveCredentialBlockTarget({ expectedTeamRef: teamRef, legacyToolName: tools[0], role: 'member' });
                }
            }
        }
        else if (card !== undefined && isCredentialSummary(card)) {
            return { action: 'block-tool', blocked: false, code: 'ambiguous-target', note: 'summary card aggregates multiple accesses with no single blockable tool; block a specific tool in the team settings' };
        }
        else {
            const hitTool = this.credentialHits.find(hit => hit.card === cardId)?.tool;
            const legacyFromQuestion = hitTool === undefined && (card === undefined || (card.source === 'health' && card.by === `credential:${session}`))
                ? /^[^\n]+ 的 ([A-Za-z][A-Za-z0-9_.:/-]{0,63}) 调用(?:触及|过长未分析)/.exec(question)?.[1]
                : undefined;
            const legacyToolName = hitTool ?? legacyFromQuestion;
            reportedTool = legacyToolName;
            resolution = resolveCredentialBlockTarget({ expectedTeamRef: teamRef, legacyToolName, role: 'member' });
        }
        if (!resolution.ok) {
            this.d.logger.warn('superagent: credential card %s: block refused (%s): %s', cardId, resolution.code, resolution.error);
            return { action: 'block-tool', ...(reportedTool !== undefined ? { tool: reportedTool } : {}), blocked: false, code: resolution.code, note: resolution.error };
        }
        const tool = resolution.capabilityId;
        if (!/^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(tool) || !blockableTool('member', tool)) {
            return { action: 'block-tool', tool, blocked: false, code: 'unblockable', note: `${tool} is a team tool a member needs to report and be stopped (or a root/transport bundle); it cannot be blocked` };
        }
        const current = this.settingsValue.blockedTools ?? [];
        if (current.includes(tool))
            return { action: 'block-tool', tool, blocked: true, already: true };
        const saved = this.saveSettings({ blockedTools: [...current, tool] }, () => true, this.d.presetOf ?? (() => undefined));
        if (!saved.ok)
            return { action: 'block-tool', tool, blocked: false, note: saved.error };
        this.d.logger.info('superagent: credential card %s: owner blocked tool %s for the team', cardId, tool);
        return { action: 'block-tool', tool, blocked: true };
    }
    /**
     * Owner 2026-11-23: a credential-access audit card nobody decided within the team's credentialAckMinutes (default 15,
     * 0 off) is closed as 「知道了」, its only option without a side effect. No other card kind, no other option. The card
     * keeps an audit record and stays on the panel for a day, marked as closed on a timeout, so the owner may decide again.
     */
    ackCredentialCards() {
        const minutes = this.settingsValue.credentialAckMinutes ?? CREDENTIAL_ACK_MINUTES_DEFAULT;
        if (minutes === 0)
            return 0;
        const at = this.now(), nowMs = Date.parse(at);
        let closed = 0;
        for (const card of this.decisions.open()) {
            if (card.source !== 'health' || !card.by.startsWith('credential:') || nowMs - Date.parse(card.at) < minutes * 60_000)
                continue;
            if (!this.decisions.autoAcknowledge(card.id, at, minutes))
                continue;
            this.healthReminders.decided(card.id, '知道了', nowMs);
            this.d.logger.info('superagent: credential card %s closed as 知道了 after %d minutes (credential-ack-timeout)', card.id, minutes);
            closed += 1;
        }
        return closed;
    }
    /**
     * #888 D5 (phase one: router and observer cards). On the owner's setting, an eligible card nobody decided gets its
     * recommendation taken: the record first, then the decision, then a host note to the proposer. It is not a workbench
     * trigger and passes no engine gate, so it is never the owner's explicit word and opens no ticket. Runs only while not
     * paused (pass() returns before it). Unfinished ones from before a restart are finished with the same delivery id.
     */
    autoApproveCards() {
        for (const card of this.decisions.autoUnfinished()) {
            if (card.decided === undefined)
                this.decisions.autoApproveDecide(card.id);
            const done = this.decisions.get(card.id);
            if (done !== undefined)
                this.tellAutoApproved(done);
        }
        const rule = this.settingsValue.autoApprove;
        if (rule === undefined || !rule.enabled || rule.armedAt === undefined)
            return 0;
        const at = this.now(), nowMs = Date.parse(at), armedMs = Date.parse(rule.armedAt);
        let room = rule.perHour - this.decisions.autoApprovedCount(nowMs - 3_600_000);
        let taken = 0;
        for (const card of this.decisions.open()) {
            if (room <= 0)
                break;
            // Levels are only ever P2 or P3 (parseSettings), so P0 and P1 never pass; a card already recorded is refused by the record.
            if (!rule.sources.includes(card.source) || !rule.levels.includes(card.level))
                continue;
            if (card.recommended === '' || !card.options.includes(card.recommended) || needsInput(card))
                continue;
            // #1265: only the owner takes a seat off a ticket.
            if (offersUnbind(card))
                continue;
            // A ticket card waits from the moment its question reached the person (the gate's clock) or when it was raised, whichever
            // is later, and only while the ticket still waits on exactly this question and not on a person (blocked or failed).
            let since = Date.parse(card.at);
            if (card.source === 'ticket') {
                const live = this.autoTicketTarget(card);
                if (live === undefined)
                    continue;
                since = Math.max(since, live.reachedMs);
            }
            if (nowMs - Math.max(since, armedMs) < rule.afterMinutes * 60_000)
                continue;
            if (!this.decisions.autoApproveRecord(card.id, at, rule.afterMinutes, `auto-${randomUUID()}`))
                continue;
            this.decisions.autoApproveDecide(card.id);
            const done = this.decisions.get(card.id);
            if (done !== undefined)
                this.tellAutoApproved(done);
            this.d.logger.info('superagent: card %s taken automatically after %d minutes (auto-approve)', card.id, rule.afterMinutes);
            taken += 1;
            room -= 1;
        }
        return taken;
    }
    /** #888 D5 phase two: the open ticket a ticket card still belongs to, when its question is the one the card asks and no person is waited on. */
    autoTicketTarget(card) {
        if (card.source !== 'ticket' || card.ticketId === undefined)
            return undefined;
        const ticket = this.store.tickets.get(card.ticketId);
        if (ticket === undefined || ticket.ended !== undefined || ticket.attention === undefined || waitsForPerson(ticket))
            return undefined;
        if (ticketCardId(ticket.id, ticket.attention.question) !== card.id || this.questionGate.held(ticket.id))
            return undefined;
        return { ticket, reachedMs: this.questionGate.reachedAt(ticket.id) ?? 0 };
    }
    /**
     * #888 D5 phase two: the decision reaches the ticket as a host note, written together with clearing its question, and only
     * then is the delivery marked done. The note carries the delivery id, so a restart in between finds it and does not write a
     * second one; a ticket that no longer waits on this question gets nothing.
     */
    applyAutoTicket(card) {
        const auto = card.autoApproved;
        if (auto === undefined || auto.deliveredAt !== undefined || card.ticketId === undefined)
            return;
        try {
            this.store.atomic(() => {
                const ticket = this.store.tickets.get(card.ticketId);
                if (ticket === undefined || ticket.inputs.some(input => input.id === auto.deliveryId))
                    return;
                if (ticket.ended !== undefined || ticket.attention === undefined || ticketCardId(ticket.id, ticket.attention.question) !== card.id)
                    return;
                const at = this.now();
                ticket.inputs.push(hostAutoDecisionNote(auto.deliveryId, card.id, card.recommended, auto.minutes, at));
                delete ticket.attention;
                ticket.updatedAt = at;
                this.store.tickets.save(ticket);
            });
        }
        catch (error) {
            this.d.logger.warn('superagent: automatic decision %s not written to its ticket yet: %s', card.id, String(error));
            return;
        }
        this.decisions.autoApproveDelivered(card.id, this.now());
        this.pass();
    }
    /** #888 D5: the host note to the proposer; marked delivered only once it reached the session. */
    tellAutoApproved(card) {
        if (card.source === 'ticket') {
            this.applyAutoTicket(card);
            return;
        }
        const auto = card.autoApproved;
        if (auto === undefined || auto.deliveredAt !== undefined)
            return;
        if ((card.source === 'router' || card.source === 'observer') && card.decided !== undefined) {
            this.notifyCardHolders(card, `card-notice:decided:${card.id}:auto:${card.decided.at}`, `[决策卡停手注] 卡 ${card.id} 已按属主自动采纳规则决为「${card.recommended}」，请按最新裁定核对当前工单，并用 a2a_ticket_read kind=card card_id=${card.id} 确认。`, card.decided.at);
        }
        const text = `[superagent decision] ${auto.deliveryId} 宿主按属主设置自动采纳了你提的决策卡的推荐项（非属主本人，等了 ${String(auto.minutes)} 分钟无人处理）：${card.question}\n决定：${card.recommended}\n这不是属主的指令：不开新工单，不放宽你的权限或接单规则；属主仍可改判。`;
        let delivered = false;
        try {
            const out = this.d.deliverToSession(card.by, text, undefined, { again: true });
            delivered = typeof out === 'boolean' ? out : out.ok;
        }
        catch (error) {
            this.d.logger.warn('superagent: automatic decision %s not told yet: %s', card.id, String(error));
        }
        if (delivered)
            this.decisions.autoApproveDelivered(card.id, this.now());
    }
    noteRefusal(rule, detail = {}) {
        SuperagentHost.touch(this.refusalCounts, rule, (this.refusalCounts.get(rule) ?? 0) + 1);
        this.refusalRecent.push({ at: (this.d.now ?? (() => new Date().toISOString()))(), rule, ...(detail.caller !== undefined ? { caller: detail.caller } : {}), ...(detail.target !== undefined ? { target: detail.target } : {}) });
        if (this.refusalRecent.length > REFUSALS_KEPT)
            this.refusalRecent.splice(0, this.refusalRecent.length - REFUSALS_KEPT);
    }
    /**
     * The settings with the pool derived from the bound canvas (design v5): the router comes out of the canvas's local
     * sessions, the rest are the members, and the canvas's remote slots are the remote members. Unbound, or bound to a
     * canvas that is gone: no members.
     */
    get settings() { return this.derive(this.settingsValue); }
    derive(stored) {
        const team = stored.canvas !== undefined ? this.d.canvasTeam?.(stored.canvas) : undefined;
        if (team === undefined)
            return { ...stored, members: [], remoteMembers: [], observers: [] };
        const members = team.local.filter(id => id !== stored.router);
        return { ...stored, members, remoteMembers: [...team.remote], observers: members.filter(id => this.d.presetOf?.(id) === OBSERVER_PRESET) };
    }
    /** Whether the team is bound to a canvas team that exists here (v5 acceptance F1/F3: otherwise nothing is protected or moved). */
    teamBound() { return this.settingsValue.canvas !== undefined && this.d.canvasTeam?.(this.settingsValue.canvas) !== undefined; }
    /** v5 acceptance F4: why sessions this host serves another team with cannot take work, if one cannot (wrong preset). */
    servesProblem() {
        const serves = this.settingsValue.serves;
        if (serves === undefined)
            return undefined;
        return presetRefusal(undefined, serves.members, this.d.presetOf ?? (() => undefined), true);
    }
    /** Why the team cannot run its canvas as bound, if it cannot (the workbench's 待你处理 shows it). */
    canvasProblem(stored = this.settingsValue) {
        if (stored.canvas === undefined)
            return 'the team is bound to no canvas team: compose it on the canvas (建队), then bind it with canvas and router';
        const team = this.d.canvasTeam?.(stored.canvas);
        if (team === undefined)
            return `the bound canvas team ${stored.canvas} does not exist on this host`;
        if (stored.router !== undefined && !team.local.includes(stored.router))
            return `the router ${stored.router} is not a local session of the canvas team ${stored.canvas}`;
        return undefined;
    }
    get routerSession() { return this.settingsValue.router; }
    /** Owner control: replace the team settings; a Policy version change is reported to the engine as upstream does. */
    /**
     * superagent-root-team R7: a root team on this instance sends this team requests from its A2A identity. The identity
     * goes on the bot list and a rule takes its requests, as the owner would set them for the market; recorded as the
     * root's change. Nothing changes when both are there already.
     */
    admitRequester(handle) {
        if (!CLI_HANDLE_RE.test(handle) || handle === this.a2a.address)
            return;
        const now = this.settingsValue;
        const listed = now.bots.a2a.includes(handle), ruled = now.rules.some(rule => rule.name === ROOT_RULE);
        if (listed && ruled)
            return;
        const out = this.saveSettings({ bots: { ...now.bots, a2a: listed ? now.bots.a2a : [...now.bots.a2a, handle] },
            rules: ruled ? now.rules : [...now.rules, { name: ROOT_RULE, text: '根团队派来的工作：照派工里写的要求做；需要人决定的先提问；做不了就如实回报。', enabled: true }] }, () => true, this.d.presetOf ?? (() => undefined), `root team ${handle}`);
        if (out.ok)
            this.d.logger.info('superagent: root team %s may now send this team requests', handle);
        else
            this.d.logger.warn('superagent: root team %s not admitted here: %s', handle, out.error);
    }
    /** A root team: each child team on this instance admits this root's identity (R7, same owner). */
    admitChildren() {
        const handle = this.a2a.address, own = this.d.hostFingerprint?.();
        if (handle === undefined || own === undefined || this.d.admitAtChild === undefined)
            return;
        for (const child of this.childTeams()) {
            const team = splitTeamRef(child.ref);
            if (team !== undefined && team.fingerprint === own)
                this.d.admitAtChild(team.name, handle);
        }
    }
    saveSettings(raw, sessionValid, presetOf = () => undefined, by = 'owner') {
        // Repositories are checked against the pool this write leads to: the canvas and router it names, or the current ones.
        const fields = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
        const pick = (key) => key in fields ? (typeof fields[key] === 'string' && fields[key] !== '' ? fields[key] : undefined) : this.settingsValue[key];
        const { canvas: _canvas, router: _router, ...unbound } = this.settingsValue;
        const nextCanvas = pick('canvas'), nextRouter = pick('router');
        const parsed = parseSettings(raw, this.derive({ ...unbound, ...(nextCanvas !== undefined ? { canvas: nextCanvas } : {}), ...(nextRouter !== undefined ? { router: nextRouter } : {}) }));
        if (!parsed.ok)
            return parsed;
        // Design v5: the canvas named must exist here, and the router must be one of its local sessions.
        if (parsed.settings.canvas !== undefined && this.d.canvasTeam?.(parsed.settings.canvas) === undefined)
            return { ok: false, error: `no canvas team ${parsed.settings.canvas} on this host: compose it on the canvas (建队) first` };
        if (parsed.settings.router !== undefined && parsed.settings.canvas === undefined)
            return { ok: false, error: 'bind the team to its canvas team (canvas) before naming its router' };
        if (parsed.settings.canvas !== undefined && this.d.canvasTaken?.(parsed.settings.canvas, this) === true)
            return { ok: false, error: `canvas ${parsed.settings.canvas} is already another team's on this instance` };
        const next = this.derive(parsed.settings);
        const team = parsed.settings.canvas !== undefined ? this.d.canvasTeam?.(parsed.settings.canvas) : undefined;
        if (parsed.settings.router !== undefined && team !== undefined && !team.local.includes(parsed.settings.router))
            return { ok: false, error: `router must be a local session of the canvas team ${parsed.settings.canvas}` };
        if (parsed.settings.router !== undefined && !sessionValid(parsed.settings.router))
            return { ok: false, error: 'router must be a joined local session' };
        // Design v5 R3: one session, one team role — a team session sits in no other canvas (a route there would reach a role).
        const elsewhere = [parsed.settings.router, ...next.members].find(id => id !== undefined && (this.d.canvasesOf?.(id) ?? []).some(name => name !== parsed.settings.canvas));
        if (elsewhere !== undefined)
            return { ok: false, error: `${elsewhere} also sits in canvas ${(this.d.canvasesOf?.(elsewhere) ?? []).filter(name => name !== parsed.settings.canvas).join(', ')}: a team session sits in no other canvas` };
        const serving = [parsed.settings.router, ...next.members].find(id => id !== undefined && this.settingsValue.serves?.members.includes(id) === true);
        if (serving !== undefined)
            return { ok: false, error: `${serving} already serves another team host: a session has one team role` };
        const wrongPreset = presetRefusal(parsed.settings.router, next.members, presetOf);
        if (wrongPreset !== undefined)
            return { ok: false, error: wrongPreset };
        const relayed = parsed.settings.canvas === this.settingsValue.canvas ? undefined : next.remoteMembers.find(row => this.d.relayedMember?.(row.ref) === true);
        if (relayed !== undefined)
            return { ok: false, error: relayedMemberRefusal(relayed.ref) };
        const before = policyVersion(this.settingsValue);
        const previous = this.settings;
        const routerChanged = parsed.settings.router !== this.settingsValue.router;
        // #888 D5 B-D5-2: the host stamps when automatic approval took effect; turning it on or widening it restamps.
        const armed = armAutoApprove(this.settingsValue.autoApprove, parsed.settings.autoApprove, this.now());
        const observerDecides = armObserverDecisionRule(this.settingsValue.observerDecides, parsed.settings.observerDecides, this.now());
        if (observerDecides !== undefined && this.settingsValue.observerDecides?.armedAt === undefined) {
            try {
                this.decisions.initializeObserverHistory();
            }
            catch {
                return { ok: false, error: 'observer decision history is unavailable' };
            }
        }
        const assistantScope = armAssistantScope(this.settingsValue.assistantScope, parsed.settings.assistantScope, this.now());
        const goal = stampTeamGoal(this.settingsValue.goal, parsed.settings.goal, this.now());
        const { autoApprove: _requested, observerDecides: _observer, assistantScope: _scope, goal: _goal, ...withoutRules } = parsed.settings;
        parsed.settings = { ...withoutRules, ...(armed !== undefined ? { autoApprove: armed } : {}), ...(observerDecides !== undefined ? { observerDecides } : {}), ...(assistantScope !== undefined ? { assistantScope } : {}), ...(goal !== undefined ? { goal } : {}) };
        this.writeSettings(parsed.settings);
        // #671: the staffing executor writes its own history line for each rule set it changes, so a write it makes is not also
        // recorded as the owner's edit (that moved the revision twice and left a line for an edit nobody made).
        if (by !== 'staffing')
            this.recordOwnerEdits(previous, parsed.settings);
        this.settingsHistory.record(this.now(), by, previous, this.settings);
        this.poolChanged();
        const after = policyVersion(parsed.settings);
        // Open tickets hear what the change means to them (upstream PolicyEffect): their rule, proactive work, their requester.
        if (before !== after)
            this.engine.policyChanged(before, after, policyEffects(previous, this.settings, this.store.tickets.open()));
        // A new router receives whatever the old one had not decided yet.
        if (routerChanged)
            for (const entry of this.candidates.values())
                entry.delivered = false;
        this.d.logger.info('superagent: team settings saved (policy %s)', after);
        this.applyModels();
        this.syncA2a();
        // superagent-team-mcp: the allowed tools or the servers may have changed; the plugin registers what members may call.
        this.d.mcpToolsChanged?.();
        this.mcpReadAt = 0;
        // #911 review: turning casting off for a member also takes back what already waits for it (this team's casts).
        const turnedOff = (parsed.settings.castOff ?? []).filter(id => !(previous.castOff ?? []).includes(id));
        const castOff = turnedOff.length > 0 ? this.withdrawCastsFor(turnedOff) : undefined;
        this.executor.launch();
        this.pass();
        const registered = this.d.registeredTools?.();
        const unresolved = this.unresolvedExtraTools(registered);
        const reportUnresolved = 'extraTools' in fields || unresolved.length > 0;
        return { ok: true, settings: this.settings, ...(castOff !== undefined ? { castOff } : {}), ...(reportUnresolved ? { unresolved } : {}) };
    }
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
    answer(ticketId, text, option, files, expectedQuestionVersion, proxy) {
        const body = text.trim();
        const hasFiles = Array.isArray(files) ? files.length > 0 : typeof files === 'string' && files.trim() !== '';
        if (body.length > 20_000)
            return { ok: false, code: 'text', error: 'text is at most 20000 characters' };
        if (body === '' && (option === undefined || option === '') && !hasFiles)
            return { ok: false, code: 'text', error: 'text is required, at most 20000 characters' };
        const ticket = this.store.tickets.get(ticketId);
        if (ticket === undefined || ticket.ended !== undefined)
            return { ok: false, code: 'ticket', error: 'no open ticket has that id' };
        if (ticket.attention === undefined) {
            if (hasFiles && typeof expectedQuestionVersion === 'string' && expectedQuestionVersion.trim() !== '') {
                // Retry recovery for an interrupted attachment-bearing answer whose ticket trigger already committed.
                for (let i = ticket.inputs.length - 1; i >= 0; i--) {
                    const inp = ticket.inputs[i];
                    if (inp.kind !== 'trigger')
                        continue;
                    const trig = this.store.triggers.get(inp.triggerId);
                    const raw = trig?.meta?.decisionAnswer;
                    if (raw !== undefined && typeof raw.cardId === 'string' && raw.questionVersion === expectedQuestionVersion.trim()) {
                        const known = this.decisions.get(raw.cardId);
                        const recovered = this.reconcileCommittedTicketAnswer(ticketId, raw.cardId, expectedQuestionVersion.trim(), known?.decided === undefined && known?.withdrawn === undefined ? known : undefined);
                        if (recovered !== undefined)
                            return { ...recovered, ...(known !== undefined ? { card: known.id } : {}) };
                    }
                }
            }
            if (option !== undefined && option !== '')
                return { ok: false, code: 'no-question', error: 'that ticket has no open question, so there is no option to answer; send the text alone to leave the holder a note' };
            if (hasFiles)
                return { ok: false, code: 'no-question', error: 'that ticket has no open question to attach files to; attachments are not accepted on a plain note' };
            if (body === '')
                return { ok: false, code: 'text', error: 'text is required, at most 20000 characters' };
            // #929: no question to answer, but the owner may still leave the holder a note (a new delivery, as an observer's note is).
            const known = new Set(ticket.inputs.map(input => input.id));
            const author = proxy === undefined ? 'owner' : 'delegate';
            const prefix = proxy === undefined ? '[属主留言]' : proxyNotePrefix(proxy);
            try {
                this.noteAs(ticketId, `${prefix} ${body}`, author);
            }
            catch (error) {
                return { ok: false, code: 'refused', error: error instanceof Error ? error.message : String(error) };
            }
            this.pass();
            // #929 gap 2: say where the note stands now, from the fields the host already keeps (nothing new is stored). Delivery runs
            // right after this returns, so it usually reads `queued` here; `user request status <triggerId>` reads it again later.
            const after = this.store.tickets.get(ticketId);
            const written = after?.inputs.findLast(input => !known.has(input.id) && (input.kind === 'note' || input.kind === 'trigger'));
            return { ok: true, noted: true, ticketId, author, ...(after !== undefined && written !== undefined ? { note: { inputId: written.id, ...(written.kind === 'trigger' ? { triggerId: written.triggerId } : {}), delivery: this.inputDelivery(after, written) } } : {}) };
        }
        const cardId = ticketCardId(ticket.id, ticket.attention.question);
        if (hasFiles && (typeof expectedQuestionVersion !== 'string' || expectedQuestionVersion.trim() === '')) {
            this.discardPendingFiles(cardId, files, ticket.attention.id);
            return { ok: false, code: 'stale', error: 'questionVersion is required when attaching files to a ticket answer' };
        }
        if (expectedQuestionVersion !== undefined && ticket.attention.id !== expectedQuestionVersion) {
            this.discardPendingFiles(cardId, files, expectedQuestionVersion);
            return { ok: false, code: 'stale', error: 'ticket question changed; re-read before answering' };
        }
        const card = this.decisions.get(cardId);
        if (card?.ownerDecisionAttempt !== undefined) {
            this.discardPendingFiles(card.id, files, expectedQuestionVersion ?? ticket.attention.id);
            return this.staleDecision(card.id);
        }
        const open = this.openTicketCard(ticket);
        if (option !== undefined && option !== '') {
            if (open === undefined) {
                this.discardPendingFiles(cardId, files, expectedQuestionVersion ?? ticket.attention.id);
                return { ok: false, code: 'no-card', error: "that ticket's question is not a card with options; answer it with text alone" };
            }
            return { ...this.decideCard(open.id, open, 'choose', option, body === '' ? undefined : body, files, false, expectedQuestionVersion, proxy), card: open.id };
        }
        // #888 D3 / #1013: a question with an option that needs input is answered with --option (while observer-held it is not
        // in `user decisions`, so point directly to `user answer <ticket> --option`).
        if (open !== undefined && needsInput(open)) {
            this.discardPendingFiles(open.id, files, expectedQuestionVersion ?? ticket.attention.id);
            const held = this.questionGate.held(ticket.id);
            return {
                ok: false, code: 'needs-input', card: open.id, options: open.options,
                ...(held ? { observerHeld: true } : {}),
                error: held
                    ? `这个问题正由观察者暂留且有需要填写的选项：直接用 user answer ${ticket.id} --option <选项文字|o2|2> <说明> 作答（暂留期间尚未出现在 user decisions）`
                    : `这个问题有需要填写的选项：用 user decide ${open.id} --option <选项文字|o2|2> [--note <说明>] [--file <路径>]（或 user answer … --option）作答，也可到决策页作答`,
            };
        }
        if (open !== undefined)
            return this.decideCard(open.id, open, 'choose', undefined, body, files, false, expectedQuestionVersion, proxy);
        // Open plain question without a structured card: never silently drop attachments — verify read-only, commit answer, then grant.
        if (!hasFiles)
            return this.attachAnswer(ticketId, body, ticket.attention.id, proxy !== undefined ? { proxy } : undefined);
        const parsed = decisionFiles(files);
        if (!parsed.ok)
            return parsed;
        if (this.d.verifyDecisionFiles !== undefined) {
            const verified = this.d.verifyDecisionFiles({
                files: parsed.files,
                teamId: this.d.decisionTeamId ?? '',
                cardId,
                questionVersion: ticket.attention.id,
                canvas: this.settingsValue.canvas ?? '',
            });
            if (!verified.ok) {
                this.discardPendingFiles(cardId, files, ticket.attention.id);
                return { ok: false, code: verified.code, error: verified.error };
            }
        }
        const at = this.now();
        const committedCanvas = this.settingsValue.canvas ?? '';
        const committedTeamId = this.d.decisionTeamId ?? '';
        const fullBody = [...(body !== '' ? [body] : []), ...parsed.files.map(f => f.ref)].join('\n');
        const out = this.attachAnswer(ticketId, fullBody, ticket.attention.id, {
            meta: { decisionAnswer: { cardId, questionVersion: ticket.attention.id, at, files: parsed.files, canvas: committedCanvas, teamId: committedTeamId } },
            deferPass: true,
            ...(proxy !== undefined ? { proxy } : {}),
        });
        if (!out.ok) {
            this.discardPendingFiles(cardId, files, ticket.attention.id);
            return out;
        }
        if (this.d.grantDecisionFiles !== undefined) {
            let granted;
            try {
                granted = this.d.grantDecisionFiles({
                    files: parsed.files,
                    teamId: this.d.decisionTeamId ?? '',
                    cardId,
                    questionVersion: ticket.attention.id,
                    canvas: this.settingsValue.canvas ?? '',
                });
            }
            catch (error) {
                return { ok: false, code: 'storage', retryable: true, error: `answer committed on ticket but attachment grant could not be persisted; retry to complete: ${error instanceof Error ? error.message : String(error)}` };
            }
            if (!granted.ok)
                return { ok: false, code: 'storage', retryable: true, error: `answer committed on ticket but attachment grant could not be persisted; retry to complete: ${granted.error}` };
        }
        if (out.answered)
            this.questionTick();
        this.pass();
        return { ok: true, triggerId: out.triggerId, thread: out.thread };
    }
    /**
     * The owner's words as a message on a new workbench Thread, attached to the ticket in one step so the router never gets it
     * as a candidate. #929: deciding the ticket's question card calls this, not `answer`, which refuses an unfilled card.
     */
    attachAnswer(ticketId, body, questionVersion, opts) {
        // #1248: `human` stays what gives an answer its effect; the host's mark says a delegate gave it.
        const meta = opts?.proxy === undefined ? opts?.meta : { ...opts.meta, ownerProxy: { name: proxyName(opts.proxy) } };
        const trigger = this.workbenchTrigger(body, undefined, undefined, meta);
        let answered = false;
        try {
            this.store.atomic(() => {
                this.engine.receive(trigger);
                this.engine.attach(ticketId, trigger.id);
                const ticket = this.store.tickets.get(ticketId);
                if (questionVersion !== undefined && ticket !== undefined)
                    answered = this.consumeAnsweredQuestion(ticket, questionVersion);
            });
        }
        catch (error) {
            return { ok: false, code: 'refused', error: error instanceof Error ? error.message : String(error) };
        }
        if (opts?.deferPass !== true) {
            if (answered)
                this.questionTick();
            this.pass();
        }
        return { ok: true, triggerId: trigger.id, thread: trigger.threads[0].id, answered };
    }
    /** #1270: an ended ticket that resumed says why on itself, so a shared Thread's doing is visible. */
    noteReopened(resumed) {
        const trigger = this.store.triggers.get(resumed.triggerId);
        if (trigger === undefined)
            return;
        const note = reopenedNote(resumed.ticketId, trigger, this.store);
        this.d.logger.info('superagent: ticket %s reopened: %s', resumed.ticketId, note);
        try {
            this.noteAs(resumed.ticketId, note, 'host');
        }
        catch (error) {
            this.d.logger.warn('superagent: reopening of %s not noted: %s', resumed.ticketId, String(error));
        }
    }
    /** The workbench Source: the owner's message, as one Trigger on a new Thread or on the Thread it continues. */
    request(text, thread, via, meta) {
        const body = text.trim();
        const error = workbenchRequestError(body, thread);
        if (error !== undefined)
            return { ok: false, error };
        const trigger = this.workbenchTrigger(body, thread, via, meta);
        try {
            const result = this.engine.receive(trigger);
            this.pass();
            return { ok: true, result, triggerId: trigger.id, thread: trigger.threads[0].id };
        }
        catch (error) {
            return { ok: false, error: String(error) };
        }
    }
    /**
     * #929 gap 2: where one input of a ticket stands with its holder, from fields the host already keeps. `read` once the holder's
     * session took it into a step (a trigger's `readAt`, a note's record in the executor); `queued` while it waits in the ticket's
     * undelivered list; `delivered` once it was handed to the holder and not yet read; `unknown` when none of these says (held back,
     * or written before the records existed). Read only.
     * @returns the standing, with the times the records hold.
     */
    inputDelivery(ticket, input) {
        const record = input.kind === 'note' ? this.executor.noteTimes(ticket.id)[input.id] : undefined;
        const readAt = input.kind === 'trigger' ? (typeof input.readAt === 'string' ? input.readAt : undefined) : record?.readAt;
        if (readAt !== undefined)
            return { state: 'read', readAt, ...(record?.deliveredAt !== undefined ? { deliveredAt: record.deliveredAt } : {}) };
        if (ticket.undelivered.includes(input.id))
            return { state: 'queued' };
        if (record !== undefined)
            return { state: 'delivered', deliveredAt: record.deliveredAt };
        if (input.kind === 'trigger' && input.deliveredTo !== undefined)
            return { state: 'delivered', ...(input.deliveredAt !== undefined ? { deliveredAt: input.deliveredAt } : {}) };
        return { state: 'unknown' };
    }
    /**
     * #929 gap 2 leftover: where one input of a ticket stands, by ticket and input id. A plain note has no trigger id, so
     * `requestStatus` cannot name it; the id `answer` returned (`note.inputId`) does. Reads what `inputDelivery` reads; stores nothing.
     * @param ticketId - the ticket the note or trigger was left on.
     * @param inputId - `note.inputId` from `answer`, or the id of a trigger input on that ticket.
     * @returns the input's standing, or a refusal naming what is missing (`ticket`, `input`, `unknown`).
     */
    inputStatus(ticketId, inputId) {
        if (typeof ticketId !== 'string' || ticketId.trim() === '')
            return { ok: false, code: 'ticket', error: 'ticket_id is required' };
        if (typeof inputId !== 'string' || inputId.trim() === '')
            return { ok: false, code: 'input', error: 'input_id is required (the note.inputId an answer returned)' };
        const ticket = this.store.tickets.get(ticketId);
        const input = ticket?.inputs.find(candidate => candidate.id === inputId);
        if (ticket === undefined || input === undefined)
            return { ok: false, code: 'unknown', error: 'no input with that id on that ticket' };
        if (input.kind !== 'note' && input.kind !== 'trigger')
            return { ok: false, code: 'input', error: 'only a note or a trigger input has a delivery to read' };
        return { ok: true, ticketId, inputId, delivery: this.inputDelivery(ticket, input) };
    }
    /**
     * #929 gap 2: where a request went. `request` hands back a trigger id and a thread and nothing about what became of it; this
     * answers from the store: the tickets that message started or reached, each with its stage and what it last reported, or that
     * the router has not judged it yet, that the Source's scope filter turned it away, or that it was judged and no ticket came of it. Read only: it changes nothing and says
     * nothing a team state read would not (a report summary is cut to 500 characters).
     * @param triggerId - the id `request` returned (wb-…).
     * @returns the request's standing, or a refusal when the id is not a workbench trigger or no request has it.
     */
    requestStatus(triggerId) {
        if (!/^wb-[0-9a-f-]{36}$/.test(triggerId))
            return { ok: false, code: 'trigger', error: 'trigger must be the id a request returned (wb-…)' };
        if (this.store.triggers.get(triggerId) === undefined)
            return { ok: false, code: 'unknown', error: 'no request on this team has that trigger id' };
        const disposition = this.store.triggers.disposition(triggerId);
        const tickets = this.store.tickets.list()
            .filter(ticket => ticket.origin.triggerId === triggerId || ticket.origin.triggerIds.includes(triggerId) || ticket.inputs.some(input => input.kind === 'trigger' && input.triggerId === triggerId))
            .map(ticket => {
            const report = ticket.assignments.findLast(assignment => assignment.report)?.report;
            // #929 gap 2: where this request's own message stands with the holder, when it reached the ticket as an input
            const sent = ticket.inputs.find(input => input.kind === 'trigger' && input.triggerId === triggerId);
            const stage = ticket.ended ? { stage: 'ended', outcome: ticket.ended.outcome } : ticketStage(ticket);
            return { id: ticket.id, title: ticket.title, stage, ...(report !== undefined ? { report: { state: report.state, summary: clip(report.summary, 500), at: report.at } } : {}), ...(ticket.attention !== undefined && ticket.ended === undefined ? { asking: true } : {}), ...(sent !== undefined ? { delivery: this.inputDelivery(ticket, sent) } : {}) };
        });
        // ticketed: it started or reached a ticket; filtered: the Source's scope filter turned it away; no-ticket: the router decided and no ticket came of it; pending: nobody has decided yet
        const status = tickets.length > 0 ? 'ticketed' : disposition?.filtered !== undefined ? 'filtered' : disposition?.decisionId !== undefined ? 'no-ticket' : 'pending';
        return { ok: true, triggerId, status, tickets };
    }
    workbenchTrigger(body, thread, via, meta) {
        const threadId = thread ?? `wb-${randomUUID()}`;
        const id = `wb-${randomUUID()}`;
        return {
            id, source: 'workbench', threads: [{ source: 'workbench', id: threadId }],
            actor: { source: 'workbench', id: via === undefined ? WORKBENCH_OWNER : via === 'cli' ? WORKBENCH_CLI : 'member' in via ? memberActor(via.member) : observerActor(via.observer) }, human: via === undefined, addressed: 'direct', at: this.now(), text: body,
            channel: { source: 'workbench', thread: threadId, address: { trigger: id } }, meta: meta ?? {},
        };
    }
    /** #990 Slice 1: read-only per-member workload summary for local `member` seats (excludes router, observers, assistants, and remote members). */
    localMemberResetWorkloads(teamId) {
        if (!this.teamBound())
            return [];
        const { canvas, router, members } = this.settings;
        const teamCanvas = canvas ?? '';
        const localMembers = members.filter(id => !id.includes('/') && id !== router && !this.isObserver(id) && !this.isAssistant(id));
        if (localMembers.length === 0)
            return [];
        const openTickets = this.store.tickets.where(ticket => ticket.ended === undefined);
        const pendingOutbox = this.store.messages.pending();
        const waitingCards = this.decisionCards();
        return localMembers.map(sessionId => {
            // #1525: a ticket the team keeps offering to the member is its work too, so it is not unloaded before the next try.
            const ticketIds = new Set([...this.executor.ticketsOf(sessionId), ...this.executor.offeredTo(sessionId)]);
            for (const ticket of openTickets) {
                if (this.executor.memberOfTicket(ticket.id)?.member === sessionId)
                    ticketIds.add(ticket.id);
            }
            const outboxCount = pendingOutbox.filter(row => row.message.ticketId !== undefined && ticketIds.has(row.message.ticketId)).length;
            const decisionCount = waitingCards.filter(card => card.by === sessionId || (card.ticketId !== undefined && ticketIds.has(card.ticketId)) || (card.relatedTicketId !== undefined && ticketIds.has(card.relatedTicketId))).length;
            return {
                sessionId,
                teamId,
                teamCanvas,
                openTickets: ticketIds.size,
                pendingOutbox: outboxCount,
                pendingDecisions: decisionCount,
                executorBackgroundJobs: this.executor.hasBackgroundJobs(sessionId),
            };
        });
    }
    /** The workbench's read: threads with their triggers, decisions and replies; tickets with their stage. */
    /**
     * Design reliability R6: what keeps this team from working, beyond what its settings already show. Codes, not words: each
     * page says them in its own language.
     * @param now - the clock, in milliseconds.
     * @returns the team's problems.
     */
    // #722: default to the host's clock, the one routerFailure.at and the engine's updatedAt are stamped with (as #721 did for the
    // decision book); the real clock here misreported a ticket quiet for days whenever the host's clock was injected.
    health(now = Date.parse(this.now()), readOnly = false) {
        const out = [];
        const loaded = this.d.sessionLoaded;
        if (loaded === undefined || !this.teamBound())
            return out;
        const { router, members } = this.settings;
        const excluded = (id) => this.d.sessionWakeExcluded?.(id) === true;
        // #990: this alert is about memory, and a session that sleeps takes none.
        const sessionLogSnapshot = (() => { try {
            return this.d.sessionLogHealth?.();
        }
        catch {
            return undefined;
        } })();
        const sessionLogEval = sessionLogHealthProblems({ router, members, loaded: member => this.hasRuntime(member), excluded, snapshot: sessionLogSnapshot });
        if (this.d.bootSettled?.() !== false) {
            if (router !== undefined && !loaded(router) && !excluded(router) && !sessionLogEval.suppressNotLoaded.has(router))
                out.push({ code: 'router-not-loaded', session: router });
            for (const member of members)
                if (!loaded(member) && !excluded(member) && !sessionLogEval.suppressNotLoaded.has(member))
                    out.push({ code: 'member-not-loaded', session: member });
        }
        // #1502: a seat unloaded for being idle counts as loaded (work wakes it), so a wake that failed for its work is said
        // here, while the host boots too: it is a wake that failed, not a session still on its way up.
        for (const member of router === undefined ? members : [router, ...members]) {
            const why = loaded(member) ? this.d.wakeRefused?.(member) : undefined;
            if (why !== undefined)
                out.push({ code: 'member-wake-refused', session: member, detail: why });
        }
        out.push(...sessionLogEval.problems);
        for (const server of this.mcp.status())
            if (server.state !== 'ready')
                out.push({ code: server.state === 'no-seat' ? 'mcp-no-seat' : 'mcp-token-unavailable', title: server.name, ...(server.problem !== undefined ? { detail: server.problem } : {}) });
        const registered = this.d.registeredTools?.();
        // #1499: a session whose tool scope cannot be read (not loaded, or unloaded while idle and still counted as loaded) is
        // the usual state, and nobody can act on it: loading the session only to check its scope lasts until the next unload.
        // memberTools keeps the row; once the scope can be read, a tool that is not in it raises `not-in-session-scope`.
        out.push(...unresolvedExtraToolHealth(this.unresolvedExtraTools(registered).filter(item => item.reason !== 'session-scope-unknown')));
        if (this.routerFailure !== undefined && router !== undefined)
            out.push({ code: 'router-turn-failed', session: router, minutes: Math.max(0, Math.floor((now - Date.parse(this.routerFailure.at)) / 60_000)), detail: this.routerFailure.error });
        const orphaned = new Set();
        if (this.orphanStopReady())
            for (const ticket of this.store.tickets.open()) {
                const target = this.orphanStopTarget(ticket);
                if (target === undefined)
                    continue;
                orphaned.add(ticket.id);
                out.push({ code: 'ticket-orphaned', ticketId: ticket.id, title: ticket.title, detail: target.reason });
            }
        for (const binding of this.executor.list()) {
            const ticket = this.store.tickets.get(binding.ticketId);
            if (ticket === undefined || ticket.ended !== undefined || orphaned.has(ticket.id) || ticketStage(ticket).stage !== 'working')
                continue;
            const minutes = Math.floor((now - Date.parse(ticket.updatedAt)) / 60_000);
            if (minutes >= QUIET_MINUTES)
                out.push({ code: 'ticket-quiet', ticketId: ticket.id, title: ticket.title, minutes });
        }
        // A queued ticket has no binding, so the quiet check above never sees it: say what it has waited for, and for how long.
        out.push(...queuedProblems(this.executor.queued(), q => this.queuedSince(q), id => this.store.tickets.get(id)?.title ?? id, now));
        // #1510 item 3: the parts of a split whose declarations differ in result, recipient or member record none until the router
        // integrates them, and retention, when it runs, archives the parent `stateKeepDays` after it ended, the conflict with it.
        // Say so while the router can integrate it (what `integrateDeliveryResult` takes); the row goes once the router has, or once
        // it no longer can. Its text fits a decision card (QUESTION_MAX), so an owner card can follow the observer's notice
        // (review of #1534, B2); a split whose ancestry cannot be read is left out, not the team's health (S2).
        const keepDays = this.d.stateKeepDays;
        for (const { deliverableId: root } of this.deliverables.conflicts()) {
            try {
                const integrable = this.integrableConflict(root);
                if (integrable === undefined)
                    continue;
                const { parent, group } = integrable;
                // A part that follows a pull request declares again on each ready report (review of #1534, round two, B2). The row lists
                // each declaration once, keyed as `declarationConflict` keys them, each part's latest first, and six at most, the most
                // parts a split has, with how many more there are: each item clipped to 80, 40 and 30 characters and the title to 200
                // keep the card under QUESTION_MAX.
                const latest = new Map(group.map(p => [p.reportingTicket, p]));
                const items = [...new Map([...latest.values(), ...group].map(p => [JSON.stringify([p.input.result, p.input.to, p.memberSession]), p])).values()];
                const detail = items.slice(0, 6).map(p => `${clip(p.input.result, 80)} → ${clip(p.input.to, 40)}（${clip(this.displayName(p.memberSession), 30)}）`).join('; ')
                    + (items.length > 6 ? `; … (+${String(items.length - 6)})` : '');
                const ended = parent.ended === undefined ? Number.NaN : Date.parse(parent.ended.at);
                const archive = keepDays !== undefined && keepDays > 0 ? new Date(ended + keepDays * 86_400_000) : undefined;
                // A keep time past what a date holds archives nothing in practice: the row says nothing of an archive, as with 0.
                const archiveAt = archive !== undefined && Number.isFinite(archive.getTime()) ? archive.toISOString() : undefined;
                out.push({ code: 'deliverable-conflict', ticketId: root, title: clip(parent.title, 200), detail, ...(archiveAt !== undefined ? { archiveAt } : {}) });
            }
            catch (error) {
                const key = `${root}\n${String(error)}`;
                if (!this.conflictRowsLeftOut.has(key)) {
                    this.conflictRowsLeftOut.add(key);
                    if (this.conflictRowsLeftOut.size > 256)
                        this.conflictRowsLeftOut.delete(this.conflictRowsLeftOut.values().next().value);
                    this.d.logger.warn('superagent: split %s left out of team health: %s', root, String(error));
                }
            }
        }
        // T8: a decision card the market refused (or this host could not shape for it) stays visible: one problem per team and card.
        // An old request the network ledger has already archived (an answer, a refusal, an abandon) or dead-lettered is history, not
        // news: it raises no `receipt-unsettled` problem. Once seen closed, the host remembers that on the request record so
        // TaskLedger's archive cap (64) and restarts do not bring the alert back; returning to owed or an unreadable ledger reports again.
        for (const p of this.outbound.unsettledProblems())
            if (!this.settledInLedger(p.task, p.ledgerClosed, readOnly ? () => undefined : closed => this.outbound.setLedgerClosed(p.card, closed)))
                out.push({ code: 'receipt-unsettled', ticketId: p.ticketId, task: p.task, title: this.store.tickets.get(p.ticketId)?.title ?? p.ticketId, detail: `对外请求 task ${p.task}：${unsettledText(p.last)}` });
        for (const p of this.reviews.unsettledProblems())
            if (!this.settledInLedger(p.task, p.ledgerClosed, readOnly ? () => undefined : closed => this.reviews.setLedgerClosed(p.thread, closed)))
                out.push({ code: 'receipt-unsettled', ticketId: p.ticketId, task: p.task, title: this.store.tickets.get(p.ticketId)?.title ?? p.ticketId, detail: `评审 task ${p.task}：${unsettledText(p.last)}` });
        for (const p of this.outbound.noteProblems())
            out.push({ code: p.kind === 'pending' ? 'outbound-note-pending' : 'outbound-note-ticket-ended', ticketId: p.ticketId, title: this.store.tickets.get(p.ticketId)?.title ?? p.ticketId, detail: `task ${p.task}` });
        // #1019: pending workbench replies to member/observer proposers stay visible until delivered to the requesting session.
        const undeliveredReplies = new Map();
        for (const row of this.store.messages.list()) {
            if (row.status !== 'pending' || row.message.channel.source !== 'workbench')
                continue;
            const proposer = this.workbenchProposerOf(row.message);
            if (proposer === undefined)
                continue;
            const queuedMs = Date.parse(row.queuedAt);
            const prev = undeliveredReplies.get(proposer.target);
            if (prev === undefined) {
                undeliveredReplies.set(proposer.target, { count: 1, oldestMs: Number.isFinite(queuedMs) ? queuedMs : now, ...(row.message.ticketId !== undefined ? { ticketId: row.message.ticketId } : {}), thread: row.message.channel.thread });
            }
            else {
                prev.count += 1;
                if (Number.isFinite(queuedMs) && queuedMs < prev.oldestMs) {
                    prev.oldestMs = queuedMs;
                    if (row.message.ticketId !== undefined)
                        prev.ticketId = row.message.ticketId;
                    prev.thread = row.message.channel.thread;
                }
            }
        }
        for (const [session, item] of undeliveredReplies) {
            out.push({
                code: 'reply-undelivered',
                session,
                count: item.count,
                minutes: Math.max(0, Math.floor((now - item.oldestMs) / 60_000)),
                ...(item.ticketId !== undefined ? { ticketId: item.ticketId, title: this.store.tickets.get(item.ticketId)?.title ?? item.ticketId } : {}),
                detail: `thread ${item.thread}`,
            });
        }
        for (const refused of this.decisionPush.problems())
            out.push({ code: 'decision-push-refused', title: `${this.settings.canvas ?? ''}/${refused.cardId}`, detail: refused.why });
        const unboundWindow = this.d.originClaimUnboundWindow?.();
        if (unboundWindow !== undefined && !unboundWindow.health.ok) {
            out.push({ code: 'origin-claim-unbound-window-hit', count: unboundWindow.health.count, detail: unboundWindow.health.detail });
        }
        const hostPkg = this.d.hostPackageDrift?.();
        if (hostPkg !== undefined && hostPkg.drift && hostPkg.runningVersion !== null && hostPkg.diskVersion !== null) {
            out.push({
                code: 'host-package-version-mismatch',
                title: hostPkg.package,
                reason: `${hostPkg.runningVersion}->${hostPkg.diskVersion}`,
                detail: hostPackageDriftDetail(hostPkg),
            });
        }
        // #1447: read-only check for `dsh-subprocess-<pid>-*` scopes whose parent host is gone. Report only; never clean.
        const orphans = this.d.orphanSubprocess?.();
        if (orphans !== undefined && orphans.orphaned) {
            out.push({
                code: 'orphan-subprocess-scopes',
                title: orphans.hostPids.join(','),
                count: orphans.count,
                detail: orphanSubprocessDetail(orphans),
            });
        }
        // #1529: the host's tools offer no code-mode API this plugin knows, so members run native tools.
        const codeModeGap = this.d.codeModeGap?.();
        if (codeModeGap !== undefined)
            out.push({ code: 'member-code-mode-off', reason: codeModeGap, detail: CODE_MODE_GAP_DETAIL[codeModeGap] ?? codeModeGap });
        // Otherwise, each local seat whose preset carries code mode but whose model saw a shell tool and no run_code on its
        // latest request this process built: a seat restored from its log says nothing before its first request since the load
        // (review of #1532, B1). On old tools that is the tools row's own `mode`, not a missing seam (S2): one setting for the
        // whole host, so the host gets one row that names its seats, keyed once on its own (`member-code-mode-off:tools-row-mode`,
        // #1551), apart from the gap above, whose cause and remedy differ (second review, S2; review of #1538, S1).
        else {
            const oldTools = this.d.toolsRowMode?.() === true;
            const seats = [];
            for (const member of members) {
                const seat = this.d.seatRequest?.(member);
                if (seat === undefined || (seat.preset !== MEMBER_PRESET && seat.preset !== MEMBER_WORK_PRESET && seat.preset !== OBSERVER_PRESET))
                    continue;
                const shell = seat.tools.find(name => name === 'bash' || name === 'pwsh');
                if (shell === undefined || seat.tools.includes('run_code'))
                    continue;
                if (oldTools)
                    seats.push(`${clip(this.displayName(member), 40)} (${shell})`);
                else
                    out.push({ code: 'member-code-mode-off', session: member, reason: 'native-tools', detail: `${shell}, no run_code` });
            }
            if (seats.length > 0)
                out.push({ code: 'member-code-mode-off', reason: 'tools-row-mode', count: seats.length, detail: clip(seats.join(', '), 400) });
        }
        if (this.settingsValue.idleSweep === true)
            out.push(...this.idleSweep(now));
        // A short id says nothing to the owner: a problem about a session carries its seat name or title when there is one
        // (owner decision card 2026-11-23). The key stays the session id, so a rename never raises a problem anew.
        return out.map(problem => {
            const raw = problem.session !== undefined ? this.memberName(problem.session) : undefined;
            // Shown text only: control characters and bidirectional controls are dropped and the length is capped; the key stays the id.
            const name = cleanName(raw);
            return name !== undefined && name !== problem.session ? { ...problem, name } : problem;
        });
    }
    /**
     * #1100: whether an unsettled outbound/review request is closed (`archived` or `dead`) in the network ledger.
     * Persists `ledgerClosed` on the host record so TaskLedger's 64-entry archive cap and restarts do not resurrect
     * `receipt-unsettled`; returning to `pending` clears it, and a missing lookup or unreadable ledger hides nothing.
     */
    settledInLedger(task, remembered, remember) {
        if (task === '' || this.d.outboundStanding === undefined)
            return false;
        let standing;
        try {
            standing = this.d.outboundStanding(task);
        }
        catch {
            return false;
        }
        if (standing === 'archived' || standing === 'dead') {
            if (remembered !== standing)
                remember(standing);
            return true;
        }
        if (standing === 'pending') {
            if (remembered !== undefined)
                remember(undefined);
            return false;
        }
        return remembered !== undefined;
    }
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
    idleSweep(now) {
        const out = [];
        if (this.d.selfChecksOf === undefined)
            return out;
        for (const binding of this.executor.list()) {
            const member = binding.member;
            if (member.includes('@'))
                continue;
            const ticket = this.store.tickets.get(binding.ticketId);
            if (ticket === undefined || ticket.ended !== undefined)
                continue;
            const since = Date.parse(ticket.assignments.find(a => a.id === binding.assignmentId)?.createdAt ?? '');
            if (!Number.isFinite(since))
                continue;
            let rows;
            try {
                rows = this.d.selfChecksOf(member);
            }
            catch {
                continue;
            }
            if (rows === undefined)
                return out;
            const problem = selfCheckIdle(rows, since, now, QUIET_MINUTES);
            if (problem !== undefined)
                out.push({ ...problem, session: member, ticketId: ticket.id, title: ticket.title });
        }
        return out;
    }
    /**
     * #924: whether the sweep can read self-check records now, asking the same reader it uses: the members it would sweep,
     * or the router when none holds a ticket. A read that throws says nothing about the others.
     */
    idleSweepReadable() {
        const read = this.d.selfChecksOf;
        if (read === undefined)
            return false;
        const held = this.executor.list().map(binding => binding.member).filter(member => !member.includes('@'));
        for (const member of held.length > 0 ? held : [this.settingsValue.router ?? '']) {
            try {
                return read(member) !== undefined;
            }
            catch {
                continue;
            }
        }
        return false;
    }
    /** A shared diagnostic for settings writes and health; state uses the same per-member resolver. */
    unresolvedExtraTools(registered) {
        const host = resolveExtraTools(this.settingsValue.extraTools, registered, (this.settingsValue.mcp ?? []).map(s => s.name)).unresolved;
        const members = buildMemberToolsView(this.settings, registered, this.d.sessionTools, this.d.sessionLoaded, id => cleanName(this.memberName(id)), id => this.isAssistant(id), this.d.toolsKnown);
        const unique = new Map();
        // A role with member rows has per-session evidence; the host fallback only covers roles without a session.
        const fallback = host.filter(item => !members.some(row => grantClass(row.role) === item.role));
        for (const item of [...fallback, ...members.flatMap(row => row.unresolved)]) {
            const key = JSON.stringify([item.role, item.name, item.reason, item.session]);
            unique.set(key, item);
        }
        return [...unique.values()];
    }
    /** #920: per-member effective and unresolved extraTools against the host registry and loaded session scopes. */
    memberTools() {
        const registered = this.d.registeredTools?.();
        return buildMemberToolsView(this.settings, registered, this.d.sessionTools, this.d.sessionLoaded, id => cleanName(this.memberName(id)), id => this.isAssistant(id), this.d.toolsKnown);
    }
    /** When a waiting Assignment began waiting: its createdAt, or undefined when the ticket or Assignment is gone. */
    queuedSince(q) {
        const ticket = this.store.tickets.get(q.ticketId);
        return ticket === undefined || ticket.ended !== undefined ? undefined : ticket.assignments.find(a => a.id === q.assignmentId)?.createdAt;
    }
    /**
     * What a queued ticket waits for, for the router's and observers' reads: the reason, the member or repository, since
     * when. Undefined when the ticket is not waiting for a member.
     */
    queueOf(ticketId) {
        const q = this.executor.queued().find(entry => entry.ticketId === ticketId);
        if (q === undefined)
            return undefined;
        const since = this.queuedSince(q);
        const minutes = since === undefined ? undefined : Math.floor((Date.parse(this.now()) - Date.parse(since)) / 60_000);
        return { priority: q.priority, reason: queueReason(q.reason, minutes), ...(q.member !== undefined ? { member: this.displayName(q.member) } : {}), ...(q.repo !== undefined ? { repo: q.repo } : {}), ...(since !== undefined ? { since } : {}), ...(q.refusedAt !== undefined ? { refusedAt: q.refusedAt } : {}) };
    }
    /**
     * The team state the owner's workbench and `a2a-net user state` read. With a `query` it computes and returns only what was
     * asked for (#1088): the thread and ticket histories dominate its size and only ever grow, so a section nobody named is
     * not built. No `query`: every section, as before.
     */
    state(query = {}, options = {}) {
        const wanted = query.only === undefined ? undefined : new Set(query.only);
        const openOnly = query.openOnly === true;
        const summaryMax = query.summaryMax;
        const ticketSummary = query.summary === true;
        const out = {};
        // `always`: a section that is returned whatever `only` names.
        const put = (key, make, always = false) => {
            if (!always && wanted !== undefined && !wanted.has(key))
                return;
            const value = make();
            if (value !== undefined)
                out[key] = value;
        };
        let loaded;
        const messages = () => { loaded ??= this.store.messages.list(); return loaded; };
        // Each problem in the words its card uses, so the workbench shows them as they are (#1525).
        put('health', () => this.health(undefined, options.readOnlyHealth === true).map(problem => ({ ...problem, text: problemText(problem) })));
        // Design Y1d/Y1e: what the installed ygl-trees can do, and this team's project and kb scope.
        put('ygl', () => ({ ...this.yglCaps(), ...(this.yglProject() !== undefined ? { project: this.yglProject() } : {}), ...(this.yglScope() !== undefined ? { scope: this.yglScope() } : {}) }));
        put('settings', () => this.settings);
        put('canvasProblem', () => this.canvasProblem());
        put('servesProblem', () => this.servesProblem());
        put('canvases', () => [...(this.d.canvasNames?.() ?? [])]);
        put('policyVersion', () => policyVersion(this.settingsValue));
        put('ruleChanges', () => this.ruleChanges.view());
        put('a2a', () => ({ enabled: this.settingsValue.sources.a2a, address: this.a2a.address ?? null, health: this.a2a.health }));
        put('refusals', () => ({ counts: Object.fromEntries(this.refusalCounts), recent: [...this.refusalRecent] }));
        put('credentialAudit', () => [...this.credentialHits]);
        put('mcp', () => ({ servers: this.mcp.status(), calls: this.mcp.calls().slice(-50) }));
        put('memberTools', () => this.memberTools());
        put('settingsHistory', () => this.settingsHistory.list());
        put('casts', () => this.castsView());
        put('modelResults', () => Object.fromEntries(this.modelResults));
        put('pullRequestProblem', () => this.prs.problem);
        put('githubIssuesProblem', () => this.issues.problem);
        // #918: metadata only; neither the reply body nor command errors belong in this retry view.
        put('replyRetries', () => messages().filter(row => row.status === 'pending' && row.message.channel.source === 'a2a' && row.retry !== undefined)
            .map(row => ({ id: row.message.id, task: row.message.channel.address.task, retry: row.retry, valid: validReplyRetry(row.retry) })));
        put('deliverables', () => this.deliverableRows());
        put('deliverablesReady', () => this.deliverables.ready);
        put('deliverableConflicts', () => [...this.deliverables.conflicts(), ...this.deliverables.integrations().filter(i => this.integrationProblem(i.root) !== undefined).map(i => ({ deliverableId: i.root, code: 'integration-result-pending', detail: this.integrationProblem(i.root) }))]);
        put('reviews', () => this.reviews.list());
        put('outbound', () => this.outbound.list());
        put('executor', () => ({ canvas: this.settingsValue.canvas ?? null, members: this.settings.members, remoteMembers: this.settings.remoteMembers, bindings: this.executor.list(), ...(this.settingsValue.idleSweep === true ? { idleSweepReader: this.idleSweepReadable() } : {}), slots: this.executor.slotProjections(), reconcileBlocked: this.executor.hasPendingReconcile(), pendingSupersedes: this.executor.pendingSupersedes(), slotReleases: this.executor.slotReleaseRecords(), priorities: this.executor.priorities(), schedulingAudit: this.executor.schedulingAuditList(), queued: this.executor.queued().map(q => { const since = this.queuedSince(q); return { ...q, reason: queueReason(q.reason, since === undefined ? undefined : Math.floor((Date.parse(this.now()) - Date.parse(since)) / 60_000)), since: since ?? null }; }) }));
        put('serves', () => this.settingsValue.serves);
        // The read side's only way to tell that the team history cannot be read: a few dozen bytes, so it is never trimmed away (#1088).
        put('error', () => this.store.loadError, true);
        // #1164: what the store and pass() have cost since this process started. Only when named: its counters move with every
        // read, so the full state stays the same twice running. Not part of `health`: it raises no card.
        if (wanted?.has('storeMeter') === true)
            put('storeMeter', () => this.store.meter.reading());
        // #64: the host's inbound OriginClaim forms by source. Only when named, for the same reason, and not part of `health` either.
        if (wanted?.has('originClaim') === true && this.d.originClaimSources !== undefined)
            put('originClaim', () => this.d.originClaimSources());
        // #64 step 2 pre-close: unified `originClaimUnboundWindow` hit counter, persisted zero-streak, and health reading.
        if (this.d.originClaimUnboundWindow !== undefined)
            put('originClaimUnboundWindow', () => this.d.originClaimUnboundWindow());
        // #1442: read-only check comparing the running `@deepseek-ai/dsh` host against the package on disk at its launch path.
        if (this.d.hostPackageDrift !== undefined)
            put('hostPackage', () => this.d.hostPackageDrift());
        // #990: read-only session log size health reading (`statSync` metadata only).
        if (this.d.sessionLogHealth !== undefined)
            put('sessionLogs', () => this.d.sessionLogHealth().reading);
        // #1447: read-only check for `dsh-subprocess-<pid>-*` scopes whose parent host is gone.
        if (this.d.orphanSubprocess !== undefined)
            put('orphanSubprocess', () => this.d.orphanSubprocess());
        put('threads', () => {
            // Workbench replies grouped by thread once, instead of a pass over every message for each thread.
            const repliesByThread = new Map();
            for (const row of messages()) {
                if (row.message.channel.source !== 'workbench')
                    continue;
                const thread = row.message.channel.thread;
                if (thread === undefined)
                    continue;
                const list = repliesByThread.get(thread);
                if (list === undefined)
                    repliesByThread.set(thread, [row]);
                else
                    list.push(row);
            }
            // `open`: the threads somebody is still waiting on, or whose open tickets follow them.
            const openIds = openOnly ? new Set(this.store.tickets.list().filter(ticket => ticket.ended === undefined).map(ticket => ticket.id)) : undefined;
            return this.store.threads.list()
                .filter(thread => openIds === undefined || thread.pending.length > 0 || Boolean(thread.evaluating) || thread.subscriptions.some(id => openIds.has(id)))
                .map(thread => {
                const decisions = this.store.decisions.byThread(thread.key);
                return {
                    key: thread.key, ref: thread.ref, createdAt: thread.createdAt, lastAt: thread.lastAt ?? null, subscriptions: thread.subscriptions,
                    evaluating: thread.evaluating ? { id: thread.evaluating.id, triggerIds: thread.evaluating.triggerIds, delivered: thread.evaluating.delivered ?? null, deadline: thread.evaluating.deadline } : null,
                    pending: thread.pending,
                    triggers: [...new Set([...thread.pending, ...(thread.evaluating?.triggerIds ?? []), ...decisions.flatMap(d => d.triggerIds)])]
                        .map(id => this.store.triggers.get(id)).filter((t) => t !== undefined)
                        .map(t => ({ id: t.id, actor: t.actor, at: t.at, text: t.text, disposition: this.store.triggers.disposition(t.id) ?? null })),
                    decisions,
                    replies: thread.ref.source === 'workbench' ? repliesByThread.get(thread.ref.id) ?? [] : [],
                };
            });
        });
        // #888 D4: an open question whose card has an option that needs input says so, for the workbench's ticket page.
        put('tickets', () => this.store.tickets.list().filter(ticket => !openOnly || ticket.ended === undefined)
            .map(ticket => ({ ...ticket, ...(ticket.attention !== undefined && this.questionNeedsInput(ticket) ? { attention: { ...ticket.attention, needsInput: true } } : {}), priority: this.executor.priorityOf(ticket.id), stage: ticket.ended ? null : ticketStage(ticket) }))
            .map(ticket => ticketSummary ? compactTicket(ticket, summaryMax) : summaryMax === undefined ? ticket : shortSummaries(ticket, summaryMax)));
        return out;
    }
    /**
     * Lightweight member snapshot (`GET /__dsh_a2a/superagent/members`, #1031):
     * returns only this team's own member roster (router, local members/observers, and remote members —
     * session id, seat name, role, loaded state, plus optional seatId/remote/repo/tip)
     * with no tickets, threads, deliverables, reports, or activity.
     * Local sessions in `settings.serves.members` (serving another host's team) are intentionally excluded
     * so callers checking membership of this team never conflate served sessions with local team members.
     */
    membersView() {
        const s = this.settings;
        const observers = new Set(s.observers);
        const seen = new Set();
        const members = [];
        const profileTip = (id) => {
            const profile = s.profiles[id];
            if (profile === undefined)
                return undefined;
            const lines = [
                ...(profile.role !== undefined ? [`角色：${profile.role}`] : []),
                ...profile.rules.filter(r => r.enabled).map(r => `规则 ${r.name}：${r.text}`),
            ];
            return lines.length > 0 ? lines.join('\n') : undefined;
        };
        const pushLocal = (id, role) => {
            if (seen.has(id))
                return;
            seen.add(id);
            const seatId = this.named.seatIdOf(id);
            const repo = s.repos[id];
            const tip = profileTip(id);
            members.push({
                sessionId: id,
                name: this.displayName(id),
                ...(seatId !== undefined ? { seatId } : {}),
                role,
                ...(role === 'member' && this.d.memberAccepting !== undefined ? { accepting: this.memberAccepting(id) } : {}),
                loaded: this.d.sessionLoaded ? this.d.sessionLoaded(id) : true,
                ...(repo !== undefined ? { repo } : {}),
                ...(tip !== undefined ? { tip } : {}),
            });
        };
        if (s.router !== undefined)
            pushLocal(s.router, 'router');
        for (const id of s.members) {
            if (id.includes('@'))
                continue;
            pushLocal(id, observers.has(id) ? 'observer' : 'member');
        }
        for (const remote of s.remoteMembers) {
            if (seen.has(remote.ref))
                continue;
            seen.add(remote.ref);
            const seatId = this.named.seatIdOf(remote.ref);
            const repo = s.repos[remote.ref];
            const tip = profileTip(remote.ref);
            members.push({
                sessionId: remote.ref,
                name: this.displayName(remote.ref),
                ...(seatId !== undefined ? { seatId } : {}),
                role: 'member',
                loaded: true,
                remote: true,
                ...(repo !== undefined ? { repo } : {}),
                ...(tip !== undefined ? { tip } : {}),
            });
        }
        return {
            teamId: this.d.decisionTeamId ?? '',
            canvas: s.canvas ?? null,
            router: s.router ?? null,
            members,
        };
    }
    /** Number of open tickets currently waiting on a person (matches workbench `personTickets()`, zero-clone). */
    personWaitingCount() {
        return this.store.tickets.countWhere(ticket => ticket.ended === undefined && ticketStage(ticket).stage === 'person');
    }
    /**
     * #1420: the tickets that state retention (#1308) moved out of this team's document, read from `archive/state-<day>.jsonl`.
     * Every one of them ended. Read-only. A file is parsed again whenever its identity or change stamps differ (ticket-dirs.ts).
     */
    archivedTickets() {
        return archivedTickets(join(this.stateDir, 'archive'), this.archivedTicketCache);
    }
    /** A ticket as the router reads it. */
    ticket(id) {
        const ticket = this.store.tickets.get(id);
        if (ticket === undefined)
            return undefined;
        // #1248: a reader of the ticket sees which messages a delegate sent, however they were attached to it.
        const inputs = ticket.inputs.map(input => {
            const delegate = input.kind === 'trigger' ? proxyOfTrigger(this.store.triggers.get(input.triggerId)) : undefined;
            return delegate === undefined ? input : { ...input, author: 'delegate', delegate };
        });
        return { ...ticket, inputs, stage: ticket.ended ? null : ticketStage(ticket) };
    }
}
