/**
 * The `/__dsh_a2a/*` admin faces and the two workbench pages (gh#77 batch B1).
 *
 * Moved verbatim out of `apply()` in `src/index.ts`: the routes register
 * when the web server settles, exactly as before. What used to be closure
 * captures now arrives through {@link AdminFaceDeps}:
 * - stable bindings (stores, helpers, config) are destructured once below, so
 *   the route bodies read as they did in index.ts;
 * - the six `let` bindings the routes read or write go through accessors on
 *   `d` (`d.ownerSeatNames = …` writes back into index.ts), keeping the live
 *   binding semantics of the closure; so does `cardCache`, which apply()
 *   declares after this registration (a destructure would hit its TDZ);
 * - `indexUrl` is index.ts's `import.meta.url`: the asset roots
 *   (`../assets/nexusDist`) resolve against the
 *   entry module, not this file (tsc mirrors src/ under lib/).
 * @module src/faces/admin
 */
import type { ScopeHint } from '../scope-hints.ts';
import type { OriginClaimUnboundWindowReading, WindowMeasureView } from '../window-measure.ts';
import type { HostPackageDriftReading } from '../superagent/host/host-package-drift.ts';
import type { Asleep } from '../superagent/host/member-idle-unload.ts';
import type { MemberSessionResetReading } from '../superagent/host/member-session-reset.ts';
import type { SessionLogHealthReading } from '../superagent/host/session-log-health.ts';
import type { OriginClaimReading } from '../origin-claim-meter.ts';
import { type CanvasRootDeps } from '../canvas-root.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
import type { Config } from '../index.ts';
import type { CardCacheEntry, InFlightRoute, RouteActivityEntry } from '../runtime.ts';
import { CanvasStore } from '../canvas-store.ts';
import { type CanvasNotifyDeps } from './canvas-notify.ts';
import { type CliDepositStore } from '../cli-deposit.ts';
import type { ForwardPreflightResult } from '../direct-forward.ts';
import type { Admission } from '../task-auth.ts';
import type { IdempotencyStore } from '../idempotency-store.ts';
import { type JoinedSessions } from '../joined-store.ts';
import type { LayoutStore } from '../layout-store.ts';
import type { AddressShut } from '../peer-door.ts';
import type { CliHomeDecision } from '../cli-home.ts';
import type { PeerStore } from '../peer-store.ts';
import { type TaskLedger } from '../task-ledger.ts';
import type { OriginClaimTarget } from '../origin-claim.ts';
import type { RelayResultCounts } from './relay-result.ts';
/** Remote-team rows cached for the state face (see refreshRemoteRows). */
export type RemoteRowsCache = {
    at: number;
    rows: {
        memberRef?: string;
        ownerRef?: string;
        team: string;
        name: string;
        origin?: string;
        via?: string;
        workspace?: string;
        harness?: string;
        legacy?: boolean;
        unreachable?: boolean;
        teams?: readonly string[];
    }[];
} | undefined;
/** Everything the admin faces used to capture from `apply()`. */
export interface AdminFaceDeps extends Pick<CanvasNotifyDeps, 'verifyOriginClaim' | 'callerLinkedToThisHost' | 'cachedCardFetch' | 'peerFetch'> {
    readonly ctx: Context;
    readonly config: Config;
    readonly logger: ReturnType<Context['logger']>;
    readonly home: string;
    readonly session: string;
    readonly lanIp: string;
    readonly PLUGIN_VERSION: string;
    /** index.ts's `import.meta.url` — the base the asset roots resolve against. */
    readonly indexUrl: string;
    readonly controlRoute: (handler: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void;
    /** The two addresses a command-line identity asks of its home; `trusted`: the caller may drive the control routes. */
    readonly clientRoute?: (handler: (req: IncomingMessage, res: ServerResponse, trusted: boolean) => void) => (req: IncomingMessage, res: ServerResponse) => void;
    /** The own port for other hosts, when one is set, and what they get at this host's own address if not its card. */
    readonly peerDoor?: () => {
        readonly port: number;
        readonly host: string;
        readonly open: boolean;
        readonly why?: string;
    } | undefined;
    readonly addressShut?: () => AddressShut | undefined;
    readonly controlTrustedWithoutKey: (req: IncomingMessage) => boolean;
    readonly readJsonBody: (req: IncomingMessage, res: ServerResponse, use: (body: {
        readonly id?: unknown;
        readonly name?: unknown;
        readonly action?: unknown;
    }) => void, maxBytes?: number) => void;
    readonly peerStore: PeerStore;
    readonly peerLinkState: (peerUrl: string) => {
        link: 'linked' | 'stranger';
        verified: boolean;
    };
    readonly originClaimHeaders: (target: OriginClaimTarget) => Record<string, string>;
    readonly refreshRemoteRows: () => void;
    readonly joinedSessions: JoinedSessions;
    readonly cliDeposits: CliDepositStore;
    /** superagent p1-mail-admission (M-2): the admission `caller` would get delivering to a deposited handle now. */
    readonly admissionRecheck: (caller: string, handle: string, local: boolean, task?: string) => Admission;
    /** #57 S1: read-only H-side forward preflight for one verified CLI identity and one target team. */
    readonly forwardPreflight?: (req: IncomingMessage, handle: string, team: string, audience?: string) => Promise<ForwardPreflightResult>;
    readonly canvasStore: CanvasStore;
    readonly canvasMemberForWrite: (ref: string, peer?: unknown) => Promise<{
        ok: true;
        member: string;
        ownerKey?: string;
    } | {
        ok: false;
        error: string;
    }>;
    /** Design v5 R3/R4: why the superagent team refuses this member on this canvas, if it does (absent: no team). */
    readonly teamCanvasRefusal?: (canvas: string, member: string) => string | undefined;
    /** docs/design/superagent-root-team.md R7: the root operations on the canvas route. */
    readonly canvasRoot?: CanvasRootDeps;
    /** #650: the agent preset a live session runs (undefined when unknown), shown on its state row. */
    readonly sessionPresetOf?: (id: string) => string | undefined;
    /** superagent-root-team R8 (S3): the root tickets each child of a root canvas holds now, for the board's state. */
    readonly rootChildrenOpen?: (canvas: string) => ReadonlyMap<string, number>;
    /** The root team identity's handle bound to this canvas (its A2A address), for the registration check. */
    readonly rootIdentityOf?: (canvas: string) => string | undefined;
    /** superagent-root-team R8/S5 (S3 review F4): a child's registration as the board reads it — 'ready', 'pending-registration' (its host's card does not list the root identity in `admits` yet), or 'unreachable' (no linked peer card for its key). */
    readonly rootChildRegistration?: (canvas: string, childRef: string, rootHandle: string | undefined) => 'ready' | 'pending-registration' | 'unreachable';
    readonly cliHomeForAdd: (handle: string, requested?: unknown) => Promise<CliHomeDecision>;
    readonly cliHomeOptions: (handle: string) => Promise<{
        homes: string[];
        unreadable: number;
        held?: true;
    }>;
    readonly layoutStore: LayoutStore;
    readonly taskLedger: TaskLedger;
    /** #731: how this host keeps its a2a journals private (per-file 0600, or the Windows directory ACL result). */
    readonly a2aDirPrivacy?: import('../windows-private-dir.ts').DirPrivacy;
    readonly reminderDiagnostics?: () => unknown;
    /** #967: confirmations waiting for the owner's click; absent when structured consent is off. */
    readonly ownerConsentWaiting?: () => import('../superagent/host/consent-waiting.ts').ConsentWaitingReport | undefined;
    readonly nudgeEscalations?: () => import('../nudge-observability.ts').NudgeEscalations;
    readonly enforceRefused?: {
        reason: string;
        blockers: readonly string[];
    };
    /** #114 S6: observe (lazily) and return the /state `authorization` block. */
    readonly authorizationView: () => unknown;
    readonly idempotencyStore: IdempotencyStore;
    /** What a person sent from the workbench, newest first. */
    readonly sentFromPage: () => readonly import('../sidebar-sends.ts').SidebarSend[];
    readonly inFlightRoutes: Map<number, InFlightRoute>;
    readonly recentActivity: RouteActivityEntry[];
    readonly teamAuditRing: {
        at: number;
        action: 'join' | 'leave' | 'archive-prune' | 'agent-less';
        team: string;
        id: string;
        ok: boolean;
        actor?: string;
        reason?: string;
    }[];
    readonly reportRing: {
        at: number;
        level: 'info' | 'warning' | 'error';
        message: string;
        session: string;
        task?: string;
    }[];
    readonly sessionNodes: Map<string, Agent>;
    readonly liveRoots: Map<string, Agent>;
    readonly memberAccepting?: (id: string) => boolean | undefined;
    readonly mountSessionNode: (agent: Agent) => void;
    readonly coldJoinedIds: () => Promise<Set<string>>;
    /** The sessions of this host that are not loaded and could join. */
    readonly unloadedSessions?: () => Promise<Array<{
        id: string;
        label: string;
        name?: string | undefined;
        workspace?: string | undefined;
    }>>;
    /** One of them has joined. */
    readonly joinedUnloaded?: (id: string) => void;
    /** #990: a session unloaded for being idle: since when, and what it showed. The work or the message that comes for it wakes it. */
    readonly asleepOf?: (id: string) => Partial<Pick<Asleep, 'since' | 'name' | 'workspace' | 'preset'>> | undefined;
    /** #990: why the last idle sweep left a loaded member loaded; undefined for a session it does not look at. */
    readonly awakeWhyOf?: (id: string) => readonly string[] | undefined;
    /** #990: a page holds these sessions open. */
    readonly openInPage: (ids: readonly string[]) => void;
    readonly wakeGuard?: () => import('../wake-guard.ts').WakeGuardSnapshot;
    /** #1416: A2A follow-ups queued on an idle session past the grace period. */
    readonly parkedFollowups?: () => readonly import('../parked-followups.ts').ParkedFollowupRow[];
    readonly teamRolePrompt?: () => import('../superagent/host/team-role-prompt.ts').TeamRolePromptStateView | undefined;
    /** #1420 slice 2b: the ticket work directories: how many, retired today, blocked (absent when the pass is off). */
    readonly ticketDirs?: () => import('../superagent/host/ticket-dir-retire.ts').TicketDirRetireState | undefined;
    /** wm#474: read-only inspection of host preset ygl mode (local vs market) and per-team router preset/tool state. */
    readonly superagentYgl?: () => import('../superagent/host/ygl-preset-state.ts').SuperagentYglStateView | undefined;
    readonly id8: (id: string) => string;
    readonly sessionLabelOf: (agent: Agent) => string;
    readonly sessionTeamOf: (agent: Agent) => string;
    readonly revokeCanvasMember: (id: string, reason: 'leave' | 'archive' | 'remove', name?: string) => boolean;
    readonly canvasMigrationState: () => Record<string, unknown>;
    /** gh#131: the local session a remote-shaped member ref reads as, if unambiguous. */
    readonly localSessionOfHandle: (ref: string) => string | undefined;
    /** gh#152: the session's canvas teams read through the local lens — a handle-stored membership of this session counts. */
    readonly canvasTeamsOfSession: (id: string) => string[];
    readonly nodeMetadataOf: (agent: Agent) => {
        name: string;
        description: string;
        workspace?: string;
    };
    readonly canvasTeamOf: (name: string) => string;
    readonly archivedSessionFilter: () => ((id: string) => boolean) | undefined;
    readonly syncJoinedFromDisk?: () => void;
    readonly pruneArchivedJoins: () => void;
    readonly pruneCanvasMemberships: () => void;
    readonly cardCache: Map<string, CardCacheEntry>;
    /** Owner-board suggestions: peer sessions sharing a peer canvas with local sessions, declared nowhere here (scope-hints.ts). */
    readonly scopeHints?: () => readonly ScopeHint[];
    readonly remoteRowsCache: RemoteRowsCache;
    readonly legacyInboundCount: number;
    /** #64 step 2: the window counters by UTC day, kept across restarts (window-measure.ts). */
    readonly originClaimWindowMeasure?: () => WindowMeasureView;
    readonly toolCallCounts?: () => import('../tool-call-counts.ts').ToolCallCountsView & {
        readonly progressiveDisclosureEnabled: boolean;
    };
    /** #64 step 2 pre-close: unified hit counter & health reading for `originClaimUnboundWindow`. */
    readonly originClaimUnboundWindow?: () => OriginClaimUnboundWindowReading;
    /** #1442: read-only check comparing the running `@deepseek-ai/dsh` host against the package on disk at its launch path. */
    readonly hostPackageDrift?: () => HostPackageDriftReading;
    /** #990: read-only session log size & RSS health summary (`statSync` metadata only). */
    readonly sessionLogHealth?: () => SessionLogHealthReading;
    /** #1447: read-only check for `dsh-subprocess-<pid>-*` scopes whose parent host is gone. */
    readonly orphanSubprocess?: () => import('../superagent/host/orphan-subprocess.ts').OrphanSubprocessReading;
    /** #64: inbound OriginClaim forms by source since this process started (origin-claim-meter.ts). */
    readonly originClaimSources?: () => OriginClaimReading;
    /** #990 Slice 1: read-only member session in-place reset candidate evaluation & capability probe. */
    readonly memberSessionReset?: () => MemberSessionResetReading;
    readonly unboundInboundCount: number;
    readonly boundMissInboundCount: number;
    readonly boundMissRecent: ReadonlyArray<{
        caller: string;
        audience: string;
        count: number;
        lastAt: number;
    }>;
    readonly claimRejectsInboundCount: number;
    readonly claimRejectsRecent: ReadonlyArray<{
        caller: string;
        callerUrl: string;
        reason: string;
        count: number;
        lastAt: number;
    }>;
    /** #1477 C-min §3.3: the pinned-key path's own counters, apart from #64's window. */
    readonly pairedPinCounts?: {
        readonly verified: number;
        readonly keyConflict: number;
        readonly revokedRefused: number;
    };
    /** #1477 3b-3a: results taken in on /a2a/relay-result. */
    readonly relayResultCounts?: Readonly<RelayResultCounts>;
    /** #1477 3b-3b, 3b-5: requests through a relay taken (on /a2a/direct and /a2a/link-check alike), the checks among them, and refusals by why. */
    readonly relayHopCounts?: {
        readonly taken: number;
        readonly checks: number;
        readonly refused: Readonly<Partial<Record<string, number>>>;
    };
    /** #1477 L8 A: the last reconciliation list written since start when pinned keys went off (a2a/relay-rollback.json). */
    readonly relayRollback?: {
        readonly at: string;
        readonly tasks: number;
    };
    /** #1477 3b-3b-ii-a: requests this host forwarded as the relay, and refused by why. */
    readonly relayForwardCounts?: {
        readonly forwarded: number;
        readonly refused: Readonly<Partial<Record<string, number>>>;
    };
    readonly relayResultForwardCounts?: {
        readonly forwarded: number;
        readonly refused: Readonly<Partial<Record<string, number>>>;
    };
    readonly ownCardUrl: string;
    /** #282 S2: this host's canvas owner fingerprint. */
    readonly ownCanvasFingerprint: string;
    ownerSeatNames: Record<string, string>;
    ownerTeamScope: boolean;
    ownerAnnounceRestartPending: boolean;
}
/**
 * Register the admin faces on a settled web server.
 * @param webServer - the settled host web server.
 * @param d - the captures listed on {@link AdminFaceDeps}.
 */
export declare function registerAdminFaces(webServer: WebServer, d: AdminFaceDeps): void;
/**
 * #282 S1: one next step for each admin refusal that carries a `code` from this mapper. Covered so far: join, leave,
 * canvas-layout, fleet-canvas-op and a cli-deposit publish; the other admin routes follow in later slices.
 * The cli-deposit `admission` query stays a bare `{ok:false}` on purpose: it never says why. Names no token or host.
 * @param code - the refusal's code.
 * @returns the step to take.
 */
export declare function adminRefusalNext(code: string): string;
