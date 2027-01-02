/**
 * The /a2a/* wire faces (gh#77 batch B2; slice 2 adds log + query).
 *
 * Moved verbatim out of apply() in src/index.ts: the routes register when
 * the web server settles, exactly as before. What used to be closure
 * captures arrives through WireDeps and is destructured once below, so the
 * route bodies read as they did in index.ts (the B1 admin.ts pattern). The
 * one accessor deviation: the log face's `legacyInboundCount += 1` (a let in
 * index.ts) goes through `d.bumpLegacyInbound()`, the same mutable-binding
 * treatment admin.ts gives its six lets. direct stays inline for slice 3.
 * @module src/faces/wire
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
import type { A2aPeerCard, A2aRouteResult } from '../types.ts';
import { type ForwardRequest } from '../direct-forward.ts';
import { CanvasStore } from '../canvas-store.ts';
import { type CliDepositStore } from '../cli-deposit.ts';
import type { IdempotencyStore } from '../idempotency-store.ts';
import type { JoinedSessions } from '../joined-store.ts';
import { type TaskLedger } from '../task-ledger.ts';
import type { ReceiptSettlement } from '../cli-deposit.ts';
import { type Admission, type AuthProof, type RemoteCliProof, type SettlementRefusal, type Settler } from '../task-auth.ts';
import { type CapacityRefusal } from '../task-delivery-capacity.ts';
import { type OriginClaimVerdict } from '../origin-claim.ts';
import type { RelayGrantScope } from '../relay-grants.ts';
import type { VerifiedUnadmittedInput } from '../verified-unadmitted.ts';
import type { Config } from '../index.ts';
import type { RequestRecoveryRuntime } from '../request-recovery-runtime.ts';
/**
 * #282 S1 (peer wire face): one concrete next step for each refusal the peer routes give
 * (`/a2a/canvas-op`, `/a2a/log`, `/a2a/query`, `/a2a/direct` before delivery). The wire keeps its numeric
 * JSON-RPC `code` (the frozen -320xx vocabulary), so the key below is internal and only `next` is added.
 * The idempotency 409 (replay / conflict) is a byte-pinned frozen body and is deliberately left unchanged.
 * Never names keys, tokens, or local file paths.
 */
export type WireRefusalKey = 'canvas-method' | 'too-large' | 'malformed' | 'untrusted-origin' | 'self-envelope' | 'not-linked' | 'superagent-team' | 'canvas-create' | 'canvas-reserved' | 'canvas-member' | 'home-pin' | 'member-refused' | 'canvas-name' | 'canvas-op' | 'internal' | 'log-method' | 'unauthorized' | 'caller' | 'log-id' | 'session-unavailable' | 'team-message' | 'task-id' | 'recovery-consent' | 'recovery-fence' | 'router' | 'acceptance-unknown' | 'cancel' | 'handoff' | 'unknown-host';
export declare function wireFaceRefusalNext(key: WireRefusalKey | (string & {}), reason?: string): string;
/**
 * #139 (design §4.4): add `settlement: {status:'refused', reason, task_id}`
 * to whatever JSON object this response ends with. The delivery face has
 * many exits (mailbox, no-wait, waiting, refusals); deferring the head until
 * the body is known keeps one rule for all of them. A non-JSON or non-object
 * body is sent unchanged.
 */
export declare function withSettlementField(res: ServerResponse, settlement: SettlementRefusal): void;
/** The cold-wake answer (mirrors index.ts's local ColdWake). */
export type ColdWake = {
    readonly kind: 'flight';
    readonly flight: Promise<Agent>;
} | {
    readonly kind: 'no-face';
} | {
    readonly kind: 'archived';
} | {
    readonly kind: 'blocked';
    readonly reason: import('../wake-guard.ts').WakeBlockReason;
    readonly detail: string;
} | {
    readonly kind: 'no-match';
};
/** routeIntoAgent's settled answer (mirrors index.ts's local union). */
export type RouteOutcome = {
    ok: true;
    reply: string;
    acceptance?: 'inserted';
    receiverBookkeeping?: 'failed';
    status?: string;
    placeholder?: boolean;
    ownTurn?: true;
} | {
    ok: false;
    error: string;
    acceptance?: 'unknown';
    localMiss?: true;
    refusal?: CapacityRefusal;
};
/** What verifyOriginClaim answers (see index.ts; reason widens to string here — the faces only interpolate it). */
export type OriginClaimResult = OriginClaimVerdict;
/** The closure captures the wire faces read (grows with each extracted face). */
export interface WireDeps {
    readonly requestRecovery?: RequestRecoveryRuntime;
    /** The team-scope switch for routing, read at call time (owner ruling 2026-11-18: one hot-applied `teamScope`). */
    readonly teamScope: () => boolean;
    /** superagent design v4: the refusal when `team` is the superagent router (it takes no A2A work), else undefined. */
    readonly superagentInbound: (team: string) => string | undefined;
    readonly memberAcceptRefusal?: (sessionId: string) => string | undefined;
    /** superagent design v4: whether `team` is the team's A2A address (its requests take no target queue slot). */
    readonly superagentIntake: (team: string) => boolean;
    /** A receipt for what a person sent from a page (the team tab, the workbench) as `team`: kept for the page, never steered into a session. */
    readonly sidebarReceipt?: (team: string, message: string, settler: Settler, verdict: ReturnType<WireDeps['settleWithVerdict']>) => boolean;
    /** Whether such a page would take this receipt (no side effect). */
    readonly sidebarClaims?: (team: string, message: string) => boolean;
    /** Design v5 (D2): the team mailbox a route to the bound team canvas lands in; undefined for any other target. */
    readonly teamMailboxOf?: (team: string) => string | undefined;
    /** Design v5 (D2): why a route straight to the team identity's handle is refused, if it is. */
    readonly teamAddressRefusal?: (team: string, message: string) => string | undefined;
    readonly ctx: Context;
    readonly logger: ReturnType<Context['logger']>;
    readonly config: Config;
    readonly cliDeposits: CliDepositStore;
    readonly canvasStore: CanvasStore;
    readonly canvasMemberForWrite: (ref: string, peer?: unknown, editorCard?: A2aPeerCard) => Promise<{
        ok: true;
        member: string;
        ownerKey?: string;
    } | {
        ok: false;
        error: string;
    }>;
    /** Design v5 R3/R4: why the superagent team refuses this member on this canvas, if it does (absent: no team). */
    readonly teamCanvasRefusal?: (canvas: string, member: string) => string | undefined;
    /** The canvas a superagent team is bound to here: only this host's owner changes it (a canvas change is a pool change). */
    readonly teamCanvasBound?: (canvas: string) => boolean;
    readonly canvasNameReserved: (name: string) => boolean;
    readonly sessionNodes: Map<string, Agent>;
    readonly joinedSessions: JoinedSessions;
    readonly idempotencyStore: IdempotencyStore;
    readonly verifyOriginClaim: (req: IncomingMessage, options?: {
        readonly cli?: boolean;
        readonly rawBody?: Uint8Array;
        readonly relay?: RelayGrantScope;
    }) => Promise<OriginClaimResult>;
    readonly forwardDirect: (request: ForwardRequest) => Promise<A2aRouteResult>;
    /** #282 S2: this host's canvas owner fingerprint. */
    readonly ownCanvasFingerprint: string;
    /** #125 P2b: this host's Ed25519 public key (base64/PEM), used to verify inbound cross-host handoff tail bindings. */
    readonly ownPublicKey?: string;
    /** #125 P2b: verify remote canvas membership from the authenticated sender host's signed full peer card. */
    readonly peerCanvasMembersOf?: (signerKey: string, originUrl: string, canvas: string) => Promise<readonly string[] | undefined>;
    /** Short 8-char session handle suffix helper. */
    readonly id8?: (id: string) => string;
    readonly diagnoseCanvas: (team: string, reason: string, caller?: string) => Promise<string>;
    readonly remoteCliProof: (handle: string, claim: Extract<OriginClaimResult, {
        ok: true;
    }>) => Promise<RemoteCliProof | undefined>;
    /** #282 S3: the basis for a receipt to a local CLI from a member frozen on this host's own forward, else undefined. */
    readonly forwardReceiptBasis: (taskId: string, caller: string, cliHandle: string, claim: Extract<OriginClaimResult, {
        ok: true;
    }>) => string | undefined;
    /** Design v5 (v5-B2): the basis on which a superagent team's host-face receipt to one of this host's own requests lands. */
    readonly teamReceiptBasis?: (taskId: string, caller: string, target: string, onBehalfOf: string | undefined, claim: Extract<OriginClaimResult, {
        ok: true;
    }>) => string | undefined;
    readonly receiptReplayAllowed: (message: string, caller: string, team: string, claim: Extract<OriginClaimResult, {
        ok: true;
    }>) => boolean;
    readonly callerLinkedToThisHost: (caller: string, callerUrl: string, callerCard: A2aPeerCard | undefined) => boolean;
    /** Whether this host knows the host that signed: a signature that holds is no more than that. */
    readonly knownHost: (req: IncomingMessage, claim: Extract<OriginClaimResult, {
        ok: true;
    }>) => Promise<boolean>;
    /** This host's own card URL (read when a request lands; set once the web server settles). */
    readonly ownCardUrl: string;
    readonly recordActivity: (dir: 'in' | 'out', team: string, peer: string, ok: boolean) => void;
    /** An accepted request with no envelope: the request and the name it claims (unverified). */
    readonly bumpLegacyInbound: (req: IncomingMessage, caller: string) => void;
    /** #317: the peer-face key gate — this host's apiKey, or a link key from the verified peer it belongs to. */
    readonly peerKeyAdmits: (req: IncomingMessage, rawBody?: Uint8Array) => Promise<boolean>;
    readonly a2aCallerRefusal: (caller: string, targetTeam?: string) => string | undefined;
    /** #114 S2: the same decision with the rule and basis that admitted the caller. */
    readonly a2aCallerAdmission: (caller: string, targetTeam?: string, cliProof?: RemoteCliProof, signerKey?: string) => Admission;
    /** #838 S2f: record a cryptographically verified caller that lacked admission for a target team (read-only fact for net-doctor). */
    readonly recordVerifiedUnadmitted?: (event: VerifiedUnadmittedInput) => void;
    /** #114 S2: this host's allowlist version right now (design §2.3). */
    readonly allowlistVersionNow: () => string;
    /** #114 S6: record the version if it moved and re-judge affected tasks (observe only). */
    readonly observeAuthorization: (cause: string) => void;
    readonly scanSessionLogList: () => Array<{
        id: string;
        mtimeMs: number;
        sizeBytes: number;
    }>;
    /** #881 v2: a session that received an outbound result body is never served to peers. */
    readonly restrictedSession?: (id: string) => boolean;
    readonly readSessionLogTail: (id: string, limit: number) => {
        ok: true;
        id: string;
        messages: Array<{
            role: string;
            text: string;
            time?: number;
        }>;
    } | {
        ok: false;
        error: string;
    };
    readonly taskLedger: TaskLedger;
    /**
     * Superagent intake (owner ruling 2026-11-14, option B): the canvas team a request from a session on a linked host may
     * reach, or undefined. Only a superagent team's canvas address, only a bound claim from a linked peer's root card whose
     * zone covers the caller, never this host's own key; the team owner's sender card decides the rest (M12).
     */
    readonly superagentIntakeBasis?: (team: string, caller: string, claim: Extract<OriginClaimResult, {
        ok: true;
    }>, taskId: string) => Promise<string | undefined>;
    /**
     * #1477 L8 A: whether a request that came through a relay may still be admitted, read where business admission ends.
     * False once pinned keys are off, and for one that would wait for its answer (`noWait` false); the host counts and logs
     * that refusal as its relayed check would.
     */
    readonly relayAdmissionOpen?: (noWait?: boolean) => boolean;
    /** Keep an admitted session delivery's text for its receiver (src/task-bodies.ts; receipts are skipped there). */
    readonly keepTaskBody?: <T>(taskId: string, target: Agent, from: string, message: string, team: string, proof: AuthProof, deliver: () => T) => T;
    /** A session here answered a message from elsewhere at once, and no row of the ledger says so. */
    readonly answered?: (taskId: string, reply: string) => void;
    readonly refuseIfFlooded: (caller: string, message: string, team: string, taskId: string, res: ServerResponse) => boolean;
    /** gh#224: refuses a new delivery once the target already owes `targetQueueCap` receipts. */
    readonly refuseIfQueueFull: (caller: string, message: string, team: string, taskId: string, mailbox: boolean, res: ServerResponse) => boolean;
    /** Settles a receipt; returns the enforce refusal of the row its header names (#139), if any. */
    readonly waitForForwardBirth: (message: string) => Promise<void>;
    readonly settleAndAnnounce: (message: string, settler?: Settler, to?: string) => SettlementRefusal | undefined;
    /** #881 v2 B2: the same settlement, with the positive verdict a receipt's mailbox row carries. */
    readonly settleWithVerdict: (message: string, settler?: Settler, to?: string) => ReceiptSettlement & {
        readonly refusal?: SettlementRefusal;
        readonly taken?: true;
    };
    readonly session: string;
    readonly resolveAgentForTeam: (team: string) => Agent | undefined;
    readonly parseCanvasTeamName: (team: string) => string | undefined;
    readonly canvasLiveAgent: (name: string | undefined, skipId?: string) => Agent | undefined;
    readonly wakeColdTeam: (team: string, skipId?: string) => ColdWake;
    readonly probeConsumption: (agent: Agent, taskId: string) => boolean;
    /** A session's own node team (`<zone>/<id8>`), the handle a member is known by. */
    readonly sessionTeamOf: (agent: Agent) => string;
    /** gh#131: the local session one of this host's own `<zone>/<id8>` handles names, if exactly one. */
    readonly localSessionOfHandle: (ref: string) => string | undefined;
    readonly cancelQueuedTask: (taskId: string, message: string, sender: string, original?: import('../task-ledger.ts').TaskRecord) => Promise<{
        removed: boolean;
        steered: boolean;
    }>;
    readonly followupRelay: (agent: Agent, text: string, sender?: string, localFrom?: string, taskId?: string, callerKey?: string, taskExpected?: boolean) => 'inserted' | void;
    readonly sanitizeFromClause: (from: string) => string;
    readonly armReceiptAutosend: (target: Agent, taskId: string, callerTeam: string | undefined, deliveredText: string, steerFloor: number) => void;
    /** #114 S5: the target's session-log length, read just before a steer. */
    readonly eventCountOf: (agent: Agent) => number;
    readonly receiptExpectationOf: (receiptTarget: string) => 'receivable' | 'process-label';
    readonly armAsyncNudge: (agent: Agent, team: string, taskId: string, delayMs: number) => void;
    readonly liveAgent: () => Agent | undefined;
    readonly callerIsAgent: (agent: Agent, caller: string) => boolean;
    readonly selfRouteText: (team: string) => string;
    readonly noWakeFaceText: (team: string) => string;
    readonly archivedColdMatchText: (team: string) => string;
    readonly noColdMatchText: (team: string) => string;
    readonly routeIntoAgent: (team: string, message: string, caller: string, taskId?: string, proofClause?: string, directHeader?: (from: string) => string, localFrom?: string, onSteered?: (target: Agent, floor: number, acceptance?: 'inserted' | void) => void, callerKey?: string, proof?: AuthProof) => Promise<RouteOutcome>;
}
/**
 * #187: what a verified claim may vouch for at settlement. The signing key always (the card was
 * fetched and its key verified); the ORIGIN only when the claim URL is that origin's root — a card
 * fetched from a path under an origin proves the path's publisher, not the origin's host.
 */
export declare function settlerClaimFields(claim: {
    ok: boolean;
    cli?: true;
    callerUrl?: string;
    card?: {
        publicKey: string;
    };
}, originOf: (url: string) => string): {
    claimOrigin?: string;
    claimKey?: string;
};
/**
 * Register the small wire faces on a settled web server.
 * @param webServer - the settled host web server.
 * @param d - the captures listed on {@link WireDeps}.
 */
/** #298: how long, and how many, sync-answered forwards are remembered for marking their duplicate receipt. */
export declare const SYNC_ANSWERED_TTL_MS = 3600000;
export declare const SYNC_ANSWERED_CAP = 256;
/**
 * #298: forwards whose final sync answer — the member's own reply, not a delivered/mailbox placeholder — was
 * fully written back to the CLI that sent them. That member's receipt for the same task, landing in that CLI's
 * mailbox unrefused, is marked a duplicate — never dropped. In memory only: after a restart the receipt arrives
 * unmarked, which is today's behaviour.
 */
export declare class SyncAnswered {
    private readonly now;
    private readonly rows;
    constructor(now?: () => number);
    note(taskId: string, handle: string, answeredBy: string): void;
    /** True once for a task answered to exactly this handle by exactly this sender; the row is consumed. */
    take(taskId: string, handle: string, sender: string): boolean;
    private sweep;
}
export declare function registerWireFaces(webServer: WebServer, d: WireDeps): void;
