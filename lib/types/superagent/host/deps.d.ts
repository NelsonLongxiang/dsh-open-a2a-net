/**
 * superagent: what a team host needs from the DSH instance it runs in (moved out of host/index.ts for the #570 line ratchet).
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/deps
 */
import type { SuperagentHost } from './index.ts';
import type { TicketFileChannel } from './ticket-files.ts';
import type { RecoveryBinding, RecoveryPermit, RecoveryProposal } from '../../request-recovery.ts';
import type { NarrowIdentity } from './narrow-outbound.ts';
import { type MemberTurn, type PrepareRunner } from './executor.ts';
import { type DecisionFile } from './decisions.ts';
import { type GhRun } from './pr-follow.ts';
import { type RemoteMember } from './policy.ts';
export interface SuperagentHostDeps {
    /** The a2a home directory; state lives under `<home>/superagent/`. */
    readonly home: string;
    /** Whether a local session is loaded and on the network, so the host can put a card into it (reliability R6). One that sleeps counts: a card wakes it (#1488). */
    readonly sessionLoaded?: (sessionId: string) => boolean;
    /** #1488: whether this local member sleeps: it is not loaded, and a card for it wakes it. */
    readonly asleep?: (sessionId: string) => boolean;
    /** #1488: whether the session's runtime is being loaded right now. */
    readonly waking?: (sessionId: string) => boolean;
    /** Start the wake of a member that sleeps, as a card for it does. */
    readonly wake?: (sessionId: string) => void;
    /**
     * #1502: why the last wake of a member that sleeps failed (the wake guard's reason, such as
     * `memory-budget`, or `wake-failed`), while its work keeps asking for it; undefined otherwise. Such a member counts as
     * loaded, so its health says this instead of `member-not-loaded`.
     */
    readonly wakeRefused?: (sessionId: string) => string | undefined;
    /** #1410: whether a local session is excluded from automatic wake (`wakeExcludeSessions`); intentionally cold seats do not raise not-loaded health cards. */
    readonly sessionWakeExcluded?: (sessionId: string) => boolean;
    /** Whether the host has been up for a while: before that, one not loaded yet is no problem. */
    readonly bootSettled?: () => boolean;
    /** #961 S1: when true, role & rule definitions live in the resident system-prompt section, so ticket cards omit repeated role/rule lines. Default false. */
    readonly teamRoleInPrompt?: boolean;
    /**
     * #961 S2: whether the resident section can be relied on for this session right now (the resolver's status is not `unavailable`).
     * A ticket card drops its role/rule lines only when `teamRoleInPrompt` is true AND this says true; absent, or false (the section
     * failed to render, the session has no team role there), the card keeps its own lines. It proves the host can render the section,
     * not that a given model step received it: that is the S2a measurement.
     */
    readonly teamRoleResident?: (sessionId: string) => boolean;
    /** #961 S2a: notified whenever `teamRoleInPrompt` is on and a card falls back to keeping its role/rule lines. */
    readonly onTeamRoleFallback?: (sessionId: string) => void;
    /** A local session's workspace directory, where a ticket's prepare command runs (reliability R1). */
    readonly workspaceOf?: (sessionId: string) => string | undefined;
    /** Runs a prepare command; tests replace it. */
    readonly runPrepare?: PrepareRunner;
    /** Selects a session's model through DSH's session/selectModel (owner 2026-11-10, 对照上游); failures are logged, never thrown. */
    readonly selectModel?: (sessionId: string, pick: {
        provider: string;
        model: string;
        reasoningEffort?: string;
    }) => Promise<boolean>;
    /**
     * Stage files from a local session's workspace on the file channel, granted to the team's canvas (decision cards C8).
     * Absent, a card takes no files.
     */
    /** Whether a local session can call a tool (its preset mounts it): the ygl-trees steps go only to a member that has them. */
    readonly hasTool?: (sessionId: string, name: string) => boolean;
    /** Staffing changes (S1a): a team's confirmation card for a change was decided. */
    readonly staffingDecided?: (changeId: string, team: import('./index.ts').SuperagentHost, confirmed: boolean) => void;
    /** #903 P0 card: what the host asks of the node's blueprint cards when the browser owner decides one. */
    readonly blueprintCards?: {
        claim(blueprint: string, card: string): {
            readonly ok: true;
            readonly entry: {
                readonly hash: string;
            };
        } | {
            readonly ok: false;
            readonly code: string;
            readonly error: string;
        };
        release(blueprint: string, card: string): void;
        run(blueprint: string, card: string, via: string): Promise<void>;
        declined(blueprint: string, card: string): void;
    };
    /** superagent-team-mcp: the HTTP exchange with a team's MCP server (fetch by default; a stub in tests). */
    readonly mcpTransport?: import('./team-mcp.ts').McpTransport;
    /** The node's identity at the market, for seat-token exchanges signed with the node key (owner 2026-11-13). */
    readonly seatSigner?: import('./seat-token.ts').SeatSigner;
    /** The seat-token exchange's HTTP (fetch by default; a stub in tests). */
    readonly seatTokenFetch?: import('./seat-token.ts').SeatTokenFetch;
    /** superagent-team-mcp: a team's MCP tools changed; the plugin registers the tools members may call again. */
    readonly mcpToolsChanged?: () => void;
    /** #920: all public tool names currently registered on this host, or undefined when no tool registry is present. */
    readonly registeredTools?: () => readonly string[] | undefined;
    /** #920: the tool names visible in one loaded session's scope, or undefined when unloaded or unavailable. */
    readonly sessionTools?: (sessionId: string) => readonly string[] | undefined;
    /** Whether this host knows a session's tools: one it has not loaded since it started may have some of its own. */
    readonly toolsKnown?: (sessionId: string) => boolean;
    /** Make the team's ygl-trees project in the team workspace (design Y1c); idempotent. */
    readonly ensureYglProject?: (name: string) => void;
    /** The team's own ygl-trees workspace directory (default `teamYglHome()`, #1241). */
    readonly yglHome?: string;
    /**
     * #1308: how many days an ended ticket, decision, trigger or outbox row stays in the team's state document before it is
     * moved to the per-day archive. `0` switches the cut off (the document then only grows, as before). Absent leaves the
     * document alone too; the plugin passes the configured value.
     */
    readonly stateKeepDays?: number;
    /** What the installed ygl-trees can do (design Y1d/Y1e); unknown when absent. */
    readonly yglCapabilities?: () => import('./ygl-home.ts').YglCapabilities;
    /**
     * Whether that read has settled (#739 review R1). Until it has, candidates and assignments wait (requests are still taken), so
     * no card goes out with steps the version would change. Absent: ready.
     */
    readonly yglReady?: () => boolean;
    /** #64: inbound OriginClaim forms by source on this host; returned by `state()` only when `originClaim` is named. */
    readonly originClaimSources?: () => import('../../origin-claim-meter.ts').OriginClaimReading;
    /** #64 step 2 pre-close: unified `originClaimUnboundWindow` hit counter & health reading written into state and health(). */
    readonly originClaimUnboundWindow?: () => import('../../window-measure.ts').OriginClaimUnboundWindowReading;
    /** #1442: read-only check comparing the running `@deepseek-ai/dsh` host against the package on disk at its launch path. */
    readonly hostPackageDrift?: () => import('./host-package-drift.ts').HostPackageDriftReading;
    /** #990: read-only session log size health snapshot (`statSync` only) for oversized-log alerts and wake-block visibility. */
    readonly sessionLogHealth?: () => import('./session-log-health.ts').SessionLogHealthSnapshot;
    /** #1447: read-only check for `dsh-subprocess-<pid>-*` scopes whose parent host is gone. Report only. */
    readonly orphanSubprocess?: () => import('./orphan-subprocess.ts').OrphanSubprocessReading;
    /** #1529: why the host's tools give team presets no code mode (`ptcGap`), or undefined when they offer a seam. */
    readonly codeModeGap?: () => string | undefined;
    /**
     * #1529: the preset a seat ran and the tool names its model saw on its latest request this process built
     * (`SeatRequests`), kept while the seat is idle-released; undefined before such a request.
     */
    readonly seatRequest?: (session: string) => {
        readonly preset: string | undefined;
        readonly tools: readonly string[];
    } | undefined;
    /** #1529: whether the host's tools present each scope by the tools row's `mode` (old tools; `presentsByMode`). */
    readonly toolsRowMode?: () => boolean;
    /** The task ledger's state of a request the team identity received (owner ruling 2026-11-18: one book for receipts owed). */
    readonly receiptLedger?: (task: string) => import('./receipts.ts').LedgerOwed;
    /** Where a request this team sent stands in the same book: still owed, dead-lettered, archived, or unknown. Archived and dead ones raise no `receipt-unsettled` health problem. */
    readonly outboundStanding?: (task: string) => 'pending' | 'dead' | 'archived' | undefined;
    /** #983 local ticket file channel; missing is a closed capability, never a fallback to card staging. */
    readonly ticketFileChannel?: TicketFileChannel;
    readonly stageFiles?: (sessionId: string, paths: readonly string[], canvas: string) => {
        ok: true;
        files: DecisionFile[];
    } | {
        ok: false;
        code: string;
        error: string;
    };
    /** #952: grant files an approved outbound card holds to the other team's address; the held bytes must still be on the file channel. */
    readonly grantFiles?: (sessionId: string, files: readonly DecisionFile[], canvas: string, to: string) => {
        ok: true;
    } | {
        ok: false;
        error: string;
    };
    /** #952: revoke the card's held grants (and the target's, when it was granted). */
    readonly revokeFiles?: (sessionId: string, files: readonly DecisionFile[], canvas: string, to: string) => void;
    /** Where this team's state lives instead, when it is not the instance's primary team (design M2). */
    readonly stateDir?: string;
    readonly decisionTeamId?: string;
    /** Whether another team on this instance holds a canvas: one canvas is one team. */
    readonly canvasTaken?: (canvas: string, self: SuperagentHost) => boolean;
    readonly logger: {
        info(format: string, ...args: unknown[]): void;
        warn(format: string, ...args: unknown[]): void;
    };
    /** Put text into a live local session as a follow-up; false when the session is not live here. What nobody says again waits for a seat that sleeps, which it wakes: that answers true. Returning `{ ok, messageId }` binds the host-issued message id to the run at claim time (#965 T08). */
    readonly memberAccepting?: (id: string) => boolean;
    readonly deliverToSession: (sessionId: string, text: string, meta?: {
        readonly ticketId: string;
        readonly run?: string;
        readonly kind: 'assign' | 'input' | 'stop';
    }, options?: {
        readonly oncePending?: boolean; /** A refusal is told to the caller, which says it again or tells its own caller, and nothing is kept. */
        readonly again?: boolean; /** #1602: told the message id before the session can take the message in (an idle one does so inside this call). A delivery that then fails leaves that id unbound. */
        readonly onMessageId?: (messageId: string) => void;
    }) => boolean | {
        readonly ok: boolean;
        readonly messageId?: string;
    };
    /** #965 T08 Rule A: optional host-side cleanup verifier (overrides default local worktree inspection; fail-closed when false or absent with no captured local workspace). */
    readonly verifyCleanup?: (input: {
        readonly ticketId: string;
        readonly assignmentId: string;
        readonly run: string;
        readonly member: string;
        readonly workspace?: string;
        readonly worktreeName: string;
    }) => {
        readonly verified: boolean;
        readonly reason?: string;
        readonly checkedAt?: string;
    };
    readonly peerTeamAddress?: (canvas: string) => string;
    readonly peerHostMatches?: (url: string, key: string) => Promise<boolean>;
    readonly peerSharedFiles?: (sender: string, recipient: string) => boolean;
    readonly deliverPeerMessage?: (sessionId: string, message: import('./peer-channel.ts').PeerMessage, binding: string) => import('./peer-channel.ts').PeerMessageStatus;
    readonly peerDeliveryStatus?: (sessionId: string, message: import('./peer-channel.ts').PeerMessage, binding: string) => import('./peer-channel.ts').PeerMessageStatus;
    /** Load a joined seat that is not running before something is said to it, and wait for it; a seat that runs is left alone. */
    readonly awaken?: (sessionId: string, limitMs?: number) => Promise<void>;
    /** Stop a session's running turn; true when one was running. */
    readonly cancelTurn?: (sessionId: string) => boolean;
    /**
     * #931 R1c: a local session's host log, projected into turns (#931 R1a), for the observer's `kind: 'context'` read;
     * undefined when this host cannot read that session's log. Absent here, every context read answers `no-log`.
     */
    readonly sessionTurns?: (sessionId: string) => readonly import('../../session-transcript.ts').TranscriptTurn[] | undefined;
    /** #990: bounded tail turn projection so observer context reads never duplicate multi-hundred-MiB full session history. */
    readonly sessionRecentTurns?: (sessionId: string, options: {
        readonly maxTurns: number;
        readonly includeText: boolean;
    }) => import('../../session-transcript.ts').RecentTranscriptProjection | undefined;
    /** #931: whether the host has marked a local session as holding content from outside this host. */
    readonly externalMarkOf?: (sessionId: string) => boolean;
    /** #931 5d: marks a local session as holding content from outside this host (a line from an assistant that holds some). */
    readonly markExternal?: (sessionId: string) => void;
    /** #931 5d: puts a message into a loaded session, into its running turn or queued for the next. Absent: `session prompt` is not available. */
    readonly seatPrompt?: (sessionId: string, message: import('@deepseek-ai/dsh-llm').UserMessage, mode: 'steer' | 'queue') => import('./assistant-session.ts').SeatDelivery;
    /** #931 R1c: raw source kinds that are an agent's, never the owner's; absent, every user line reads as the owner's (redacted). */
    readonly observerContextAgentKinds?: ReadonlySet<string>;
    /** What a session's ended turn left: whether its shell jobs have ended, and its last words. */
    readonly memberTurn?: (sessionId: string) => MemberTurn | undefined;
    /** #931 R2b: writes the owner-delegate audit row of an `a2a_user` call; false or absent refuses the call. */
    readonly assistantUserAudit?: (row: import('./assistant-user.ts').AssistantUserAudit) => boolean;
    /** #931 R2c: reads the node's audit for the rows `match` keeps, newest first (the `a2a_user` calls one team's panel lists). */
    readonly assistantAuditRead?: (match: (row: import('./owner-delegate.ts').OwnerDelegateAuditEntry) => boolean, limit: number) => readonly import('./owner-delegate.ts').OwnerDelegateAuditEntry[];
    /** #931 R3c: optional ygl evidence probe for `FOCUS` when `TeamSettings.goal.node` is set. Absent or failing degrades to `ygl-skipped`. */
    readonly yglEvidenceProbe?: import('./assistant-events-runner.ts').YglEvidenceProbe;
    /** #931 R3c: optional timeout (ms) for async `yglEvidenceProbe`. */
    readonly yglProbeTimeoutMs?: number;
    /** #931 R3e: optional post-hoc verification/review signals for the assistant self-scorecard; absent layers stay explicitly `unavailable`. */
    readonly scorecardSignals?: () => {
        readonly reviewedCount?: number;
        readonly adoptedCount?: number;
        readonly interruptedGoodDirectionCount?: number;
        readonly checkedCount?: number;
        readonly falseCompletionCount?: number;
    } | undefined;
    /** #931 R1e: a loaded session's waiting messages, queued for its next turn and steered into this one; undefined when unread. */
    readonly seatQueues?: (sessionId: string) => {
        readonly queued: number;
        readonly steered: number;
    } | undefined;
    /** #931 R1e: the reason kind of a loaded session's newest finished turn. */
    readonly sessionStopReason?: (sessionId: string) => string | undefined;
    /** #931 R1e: the prompt-templates plugin's metadata about one seat (lesson counts, active cards, interventions). */
    readonly seatNotes?: (sessionId: string) => import('./self-check-read.ts').SeatNotes;
    /** The person's own message a session's turn answers, if that is what it answers (design D11). */
    readonly personMessage?: (sessionId: string) => PersonMessage | undefined;
    /** #967 G2/G3: opt-in content-hash-bound structured owner consent gate (default false). */
    readonly structuredConsent?: boolean;
    readonly consentGate?: import('./consent-gate.ts').StructuredConsentGate;
    /** A local session's name, for the router's list of members. */
    readonly sessionName?: (sessionId: string) => string | undefined;
    /** `gh` for reading pull requests; the operator's by default, tests stub it. */
    readonly gh?: GhRun;
    /** A repeating timer; returns its disposer. */
    readonly interval: (fn: () => void, ms: number) => () => void;
    readonly now?: () => string;
    /** This host's own base URL for the team identity's CLI, once the web server listens. */
    readonly homeUrl?: () => string | undefined;
    /**
     * Observer phase 1: read the same host's dsh-prompt-templates read-only faces (`/plugins/dsh-prompt-templates/<path>`).
     * Defaults to a loopback GET through homeUrl; tests stub it. Resolves to the HTTP status and parsed body.
     */
    readonly templatesRead?: (path: string) => Promise<{
        status: number;
        body: unknown;
    }>;
    /**
     * T5-B: one session's wrap-up self-check log from the same host's dsh-prompt-templates; undefined when the plugin, its
     * self-check, or a version with the read is not there (the sweep then says nothing about self-checks).
     */
    readonly selfChecksOf?: (sessionId: string) => ReadonlyArray<{
        kind: string;
        conclusion: string | null;
        deadline: string | null;
        at: string;
    }> | undefined;
    /**
     * Observer phase 2 (T5-A): cast a card through the same host's dsh-prompt-templates service (`ctx.promptTemplates`).
     * Undefined when the plugin, or a version with the service, is not on this host. The plugin recognizes the caller as
     * this a2a plugin; who may ask (the team's observer, into its own team's sessions) is checked here, before this call.
     */
    /** #902 S3: whether a local session is in a turn now (true), idle (false), or unknown here (undefined). */
    readonly sessionBusy?: (sessionId: string) => boolean | undefined;
    /**
     * #902 review (#910 B1): what the plugin's cast declares it does (dsh-prompt-templates #89+). Undefined on an older
     * plugin: then only insert is offered, since an older cast may ignore a mode it does not know.
     */
    readonly castCapabilities?: () => {
        modes: readonly string[];
        origin: boolean;
        confirmedDelivery: boolean;
    } | undefined;
    readonly castCard?: (input: {
        sessionId: string;
        templateId: string;
        reason: string;
        basis?: string;
        authorSession?: string;
        mode?: 'queue';
        origin?: string;
    }) => {
        ok: boolean;
        code?: string;
        error?: string;
        queued?: number;
        id?: string;
    } | undefined;
    /**
     * #902 S1: the same plugin's durable cast queue — list (no text) and withdraw. Undefined when the plugin, or a version
     * with the queue, is not on this host.
     */
    readonly castQueue?: () => {
        list(filter: {
            sessionId?: string;
            state?: string;
            limit?: number;
            origin?: string;
        }): {
            ok: boolean;
            items?: unknown[];
            code?: string;
            error?: string;
        };
        withdraw(input: {
            sessionId: string;
            id: string;
            origin?: string;
        }): {
            ok: boolean;
            withdrawn?: boolean;
            code?: string;
            error?: string;
        };
    } | undefined;
    /**
     * #902 S2: the same plugin's author-session cards — write (create or edit) and delete a card in one session's own
     * templates. Undefined when the plugin, or a version with them (#87), is not on this host.
     */
    readonly cardDrafts?: () => {
        draft(input: {
            authorSession: string;
            id?: string;
            name: string;
            content: string;
            description?: string;
        }): {
            ok: boolean;
            id?: string;
            name?: string;
            content_sha256?: string;
            created?: boolean;
            code?: string;
            error?: string;
        };
        remove(input: {
            authorSession: string;
            id: string;
        }): {
            ok: boolean;
            deleted?: boolean;
            code?: string;
            error?: string;
        }; /** #908 review: whether the author session still has that template. */
        has(authorSession: string, id: string): boolean;
    } | undefined;
    /** This host's API key (the CLI's control credential). */
    readonly apiKey?: () => string | undefined;
    /** The origin this host publishes as its own (its card URL's): what the team identity's claims are bound to. */
    readonly claimAudience?: () => string | undefined;
    /** Query only this team's exact persisted outbound attempt; missing/failed is not non-delivery evidence. */
    readonly narrowRecovery?: {
        identity: (caller: string) => NarrowIdentity | undefined;
        proposal: (binding: RecoveryBinding) => Promise<RecoveryProposal>;
        transport: (permit: RecoveryPermit, mode: 'send' | 'query', current: () => boolean) => Promise<{
            accepted: boolean;
            ready?: boolean;
        }>;
        receipt: (binding: RecoveryBinding, caller: string, message: string) => boolean;
    };
    /** #888 D3: whether a staged file is still on the file channel (an input that is a file must be). */
    readonly blobExists?: (sha256: string) => boolean;
    /**
     * #929 / #951 S1b: read-only pre-commit verification that every attached file ref belongs to this host and is either
     * already granted to this team's canvas or pending-staged for this exact `(teamId, cardId, questionVersion)`. Performs
     * zero writes so a pre-commit refusal or crash never leaves a newly visible canvas grant.
     */
    readonly verifyDecisionFiles?: (args: {
        readonly files: readonly {
            readonly ref: string;
            readonly name: string;
            readonly sha256: string;
            readonly size: number;
        }[];
        readonly teamId: string;
        readonly cardId: string;
        readonly questionVersion?: string;
        readonly canvas: string;
    }) => {
        readonly ok: true;
    } | {
        readonly ok: false;
        readonly code: string;
        readonly error: string;
    };
    /**
     * #929 / #951 S1b: idempotent post-commit promotion of pending decision attachments to this team's canvas grant.
     * Called only after the ticket answer or decision has durably committed; never rolls back granted attachments.
     */
    readonly grantDecisionFiles?: (args: {
        readonly files: readonly {
            readonly ref: string;
            readonly name: string;
            readonly sha256: string;
            readonly size: number;
        }[];
        readonly teamId: string;
        readonly cardId: string;
        readonly questionVersion?: string;
        readonly canvas: string;
    }) => {
        readonly ok: true;
    } | {
        readonly ok: false;
        readonly code: string;
        readonly error: string;
    };
    /** #929 / #951 S1b: revoke un-committed pending decision attachment grants when a submission is rejected or stale. */
    readonly discardPendingDecisionFiles?: (args: {
        readonly files: readonly {
            readonly sha256: string;
        }[];
        readonly teamId: string;
        readonly cardId: string;
        readonly questionVersion?: string;
    }) => void;
    /** #881 v2: the host's disclosure policy for outbound result bodies; absent means deny all. */
    readonly disclosure?: import('./outbound-disclosure.ts').DisclosurePolicy;
    /** #881 v2: mark a session restricted before a body reaches it; true only when the mark is on disk. */
    readonly restrict?: (sessionId: string) => boolean;
    /** #881 v2: whether a session received an outbound result body. */
    readonly restricted?: (sessionId: string) => boolean;
    readonly outboundOutcome?: (input: {
        sender: string;
        task: string;
        address: string;
        message: string;
    }) => {
        delivery: 'unknown' | 'not-sent' | 'accepted';
    };
    /**
     * PR-C2: a signed request to another a2a host (OriginClaim, body-bound, on this host's card key). Absent: no remote
     * members can be reached and no team can be served.
     */
    readonly signedPost?: (baseUrl: string, path: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;
    /** A local session's `<zone>/<id8>` handle, and the local session a handle of this host names. */
    readonly handleOf?: (sessionId: string) => string;
    readonly localSessionOf?: (handle: string) => string | undefined;
    /** #1477: whether a remote session's host is reached through a relay only, so no work of this team can get there. */
    readonly relayedMember?: (ref: string) => boolean;
    /** Tests shorten the A2A mailbox poll. */
    readonly a2aPollSeconds?: number;
    /** Tests stub the CLI. */
    readonly runCli?: (args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<string>;
    /** Settings were written: who is router or member may have changed (PR-D re-applies the role tool lists). */
    readonly onRolesChanged?: () => void;
    /**
     * Design v5: a canvas team this host owns, as the team reads it — its local sessions (in canvas order), and its members
     * on other hosts with the key the canvas pinned and that host's base URL (empty while unknown). CLI handle slots are
     * not team members. Undefined when no canvas team has that name. Absent: no team can be bound.
     */
    /** docs/design/superagent-pi-platform.md P1/P2: whether a CLI handle is a Pi seat deposited on this host, with the key to pin. */
    readonly piSeat?: (handle: string) => {
        ok: true;
        key: string;
    } | {
        ok: false;
        error: string;
    };
    /** docs/design/superagent-pi-platform.md P3: put a card into a Pi seat's CLI mailbox; false when its deposit is gone or re-keyed. */
    /** `run`: the mailbox row's context id (#688 R2/C1): the binding's run id for work, `stop.<run>` for a stop of that run. */
    readonly piDeliver?: (handle: string, pinnedKey: string, text: string, ticketId: string, run?: string) => boolean;
    readonly canvasLabel?: (name: string) => string | undefined;
    readonly canvasTeam?: (name: string) => {
        readonly local: readonly string[];
        readonly remote: readonly RemoteMember[]; /** superagent-root-team: a root's child teams. */
        readonly children?: ReadonlyArray<{
            readonly ref: string;
            readonly slots: number;
        }>;
    } | undefined;
    /** Design v5 (D2): the host-face sender of the team's replies to requests that came through its canvas address. */
    readonly teamSend?: (args: readonly string[], mailbox?: string) => Promise<string | undefined>;
    /**
     * superagent-market-progress-roster P3: whether a canvas remote member (its pinned ref) declares a capability on its
     * verified card, and the roster report's send — a fire-and-forget direct message from this host's process face (no
     * debt booked, no queue slot), on its own task id. The host's card key fingerprint names the host in the report.
     */
    readonly memberDeclares?: (ref: string, capability: string) => boolean;
    /** Named dispatch N1: whether an A2A caller (its handle) is a pinned canvas remote member whose verified card declares a capability. */
    readonly callerDeclares?: (caller: string, capability: string) => boolean;
    readonly rosterSend?: (ref: string, text: string, taskId: string) => Promise<void>;
    readonly hostFingerprint?: () => string | undefined;
    /** superagent-root-team R7: let a root team's identity send requests to a child team on this instance (its bot list and a rule). */
    readonly admitAtChild?: (childCanvas: string, rootHandle: string) => void;
    /** Refresh the peers' verified cards in the host's card cache (at most once a minute each); the roster's targets are read from it. */
    readonly warmPeerCards?: () => void;
    /** The canvas teams this host owns, by name (the owner binds one of them). */
    readonly canvasNames?: () => readonly string[];
    /** The agent preset a live local session runs (undefined: not loaded, or no preset registry). */
    readonly presetOf?: (sessionId: string) => string | undefined;
    /** The canvas teams a local session sits in (any slot shape that names it). */
    readonly canvasesOf?: (sessionId: string) => readonly string[];
}
/** The candidate card the router reads: bounded facts and the ids its decision names, never authority. */
/** A message a person typed into a session: only the host can mark one. */
/** Who a workbench request is from, when it is not the owner at the page: their terminal, or an observer. */
export type WorkbenchVia = 'cli' | {
    readonly observer: string;
} | {
    readonly member: string;
};
export interface PersonMessage {
    readonly id: string;
    readonly atMs: number;
    readonly text: string;
}
