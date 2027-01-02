import s from '@deepseek-ai/schemastery';
import type { SettlementMode } from './task-auth.ts';
/** One reception desk configured on this host: answers a colleague's question using only the attached page and the manual folder. */
export interface DeskConfig {
    /** Short desk name: lowercase letters, digits and hyphens, at most 32 chars. */
    readonly name: string;
    /** Human-facing desk title inserted into the prompt. */
    readonly title: string;
    /** Absolute path to the folder holding top-level `.md` / `.txt` manuals. */
    readonly folder: string;
    /** Optional provider route override for this desk's sessions. */
    readonly provider?: string;
    /** Optional model id override for this desk's sessions. */
    readonly model?: string;
    /** Optional reasoning effort override for this desk's sessions. */
    readonly effort?: string;
}
/** One signed zone delegation published on this node's agent card. */
export interface DelegateConfig {
    /** The delegated name; resolves zone-relatively at route time. */
    readonly name: string;
    /** Base URL of the zone the name resolves in. */
    readonly url: string;
    /** Base64 SPKI DER binding to the target zone's card key; `''` leaves the delegation unbound. */
    readonly publicKey: string;
}
/** Deployment-varying A2A node facts; every field has a declared default. */
export interface Config {
    /** `X-API-Key` value sent on peer requests and required by the control routes; empty disables the header. */
    readonly apiKey: string;
    /** Exclude proxy-shaped requests from socket-only control trust. */
    readonly rejectProxiedLoopbackControl?: boolean;
    /**
     * This node's caller label. `''` (the default) derives `dsh-host-<8 hex>`
     * from a per-home node id created on first use, so two deployments mounting
     * defaults do not collide while a persisted home keeps the label stable
     * across restarts.
     */
    readonly session: string;
    /** Team name this node exposes for direct routing. */
    readonly team: string;
    /** S4 fix 3: audit (default) or refuse host-side (agent-less) routing calls. */
    readonly gateAgentLessCalls: 'audit' | 'refuse';
    /** #114 S4: settlement authorization — off, observe (record would-refuse, settle as before), enforce. */
    readonly settlementAuth: SettlementMode;
    /**
     * Publish this node's `/.well-known/agent-card.json` on the shared web
     * server (peer discovery). Requires the web server in the composition;
     * the card carries this node's team, capabilities, referral list, and
     * joined session teams so peers find it without a central directory.
     */
    readonly announce: boolean;
    /**
     * gh#193: send nothing to any peer. Every outbound peer request — card
     * reads, directory sweeps, routes, log reads, canvas pings and canvas-op
     * relays — goes through one fetch that refuses while this is on, so a
     * test host stays dark even with learned peers in `a2a/peers.json`
     * (which is left untouched). Inbound faces keep answering. Default false.
     */
    readonly isolated: boolean;
    /** Forward online local CLI deliveries one hop after a local miss. Default on from 0.6.38; explicit false opts out. */
    readonly forwardDirect: boolean;
    /** Explain which canvas relationship the sender should check after a scope refusal. Default false. */
    readonly forwardDirectScopeHint: boolean;
    /** Observer ruling 2026-11-23: at most this many progress receipts per owed task skip team-scope as receipts of an admitted task. */
    readonly receiptBypassProgressMax: number;
    /** Observer ruling 2026-11-23: the shortest gap between two such progress receipts. */
    readonly receiptBypassProgressIntervalMs: number;
    /** #853 re-review: at most this many distinct attention questions per owed task skip team-scope as receipts of an admitted task. */
    readonly receiptBypassAttentionMax: number;
    /**
     * superagent design v4: run superagent's domain engine in this host (router, Sources, tickets). On by default and idle
     * until the owner binds a canvas team and names its router in the workbench; `false` turns it off.
     */
    readonly superagent?: boolean;
    /**
     * #961 S1: keep team role and rule definitions in a resident system-prompt section (`a2a:team-role`, order 8900)
     * and omit those repeated definition lines from ticket cards. Default false (opt-in).
     */
    readonly superagentTeamRoleInPrompt: boolean;
    /** #1308: days ended work stays in a team's superagent state document before it is moved to the per-day archive; 0 keeps all. */
    readonly superagentStateKeepDays: number;
    /** #1420 slice 2b: what the hourly pass over ticket work directories does: off, report (lists what it would do), act. */
    readonly superagentTicketDirRetire: 'off' | 'report' | 'act';
    /** #1420 slice 2c: what that pass does with rebuildable middleware and the tmp/ of ended tickets: off, report, act. */
    readonly superagentTicketDirPurge: 'off' | 'report' | 'act';
    /** #990 Slice 1: opt-in periodic in-place reset policy for long-running local member sessions; default off (read-only candidate evaluation in Slice 1). */
    readonly superagentMemberSessionResetEnabled: boolean;
    /** #990 Slice 2: opt-in execution switch for eligible member session resets via `@local/dsh-session-inplace-reset >= 0.13.8`; requires `superagentMemberSessionResetEnabled: true`; default off. */
    readonly superagentMemberSessionResetExecute: boolean;
    /** #990 Slice 1: log-size threshold (MiB) for member session reset eligibility; 0 disables size trigger. */
    readonly superagentMemberSessionResetLogMiB: number;
    /** #990 Slice 1: session age threshold (hours) for member session reset eligibility; 0 disables age trigger. */
    readonly superagentMemberSessionResetMaxAgeHours: number;
    /**
     * #990 rollback switch for the sleep of idle sessions. `false` keeps every loaded session loaded.
     * `DSH_SUPERAGENT_IDLE_UNLOAD=0` forces the same switch off without editing config.
     */
    readonly superagentIdleUnload: boolean;
    /** #990: minutes a session that joined must be idle, with no work under way, before its runtime is unloaded. Default 15. */
    readonly superagentIdleUnloadMinutes: number;
    /** Whether a goal that a passing failure of the model broke off is taken up again. Default true. */
    readonly goalPickup: boolean;
    /** Whether a goal that was going on when the host stopped goes on after its restart; `goalPickup` has to be on. Default false. */
    readonly goalPickupOnRestart: boolean;
    /** Actions a deputy (`speaker.via`) cannot authorise without the owner's own approval; listed in the host-written lead before the prompt body. Empty omits the clause. */
    readonly ownerDeputyNeedsOwner: string[];
    /**
     * #967 G2/G3: require explicit browser owner UI confirmation bound to the proposal content hash before
     * `superagent_blueprint_apply`, `superagent_issue_file`, `superagent_rules_apply`, or `a2a_member_rules_apply` runs.
     * Off by default (`false`) so existing timestamp-gate deployments keep their current behavior.
     */
    readonly superagentStructuredConsent?: boolean;
    /** #909 S4w: register the single `a2a` entry (help + domain/action) next to the legacy tools; default off. */
    readonly superagentProgressiveDisclosure?: boolean;
    /** #838 S2b: allow the receiving host's browser owner to auto-admit the paired blueprint's named host member on `accept`; default off. */
    readonly pairReceiverAutoAdmit?: boolean;
    /** Human-facing name published on the agent card. */
    readonly agentName: string;
    /**
     * Base URLs of seed peer nodes. `a2a_teams` lists teams discovered from
     * the peers' agent cards and `a2a_route` connects to the owning peer's
     * `/a2a/direct` endpoint. The list is a seed set: referral URLs learned
     * from fetched cards join a bounded, quality-scored peer store persisted
     * at `<dsh-home>/a2a/peers.json`.
     */
    readonly peers: string[];
    /**
     * Zone delegation records published (signed) on this node's agent card:
     * each entry publishes `name` as resolvable in the zone at `url`, so a
     * route for `name` walks the delegation chain (at most 5 hops, cycles
     * fail closed).
     */
    readonly delegates: DelegateConfig[];
    /**
     * gh#9+gh#10 OriginClaim window (docs/protocol/delivery-origin-auth.md §4):
     * closed by default since #64 step 1 (false). While an operator opens it
     * (true), a delivery/log request with NO envelope still
     * walks N3 admission and increments the legacyInbound warn metric; when
     * the operator closes it (post fleet flip), an absent envelope rejects
     * `untrusted-origin` — same code as a failed signature (M1: a
     * self-asserted already-linked name must not pass on shape alone).
     */
    readonly originClaimWindow: boolean;
    /**
     * OriginClaim unbound window (docs/protocol/delivery-origin-auth.md §2.1):
     * closed by default since #64 step 2 (false): signs and accepts the
     * audience-bound form only; unbound-only v1 envelopes reject with
     * `unbound-closed`. Set `originClaimUnboundWindow: true` to reopen during
     * rollback (also signs v1 and accepts unbound v1, counted as unboundInbound).
     */
    readonly originClaimUnboundWindow: boolean;
    /**
     * #1477 C-min (O5 A): verify a paired host's OriginClaim with the Ed25519 key pinned at pairing, without fetching its
     * card. Default false; hot through the owner-settings face (`network.originClaimPinnedKeys`). See
     * docs/protocol/delivery-origin-auth-c-min.md §3.1.
     */
    readonly originClaimPinnedKeys: boolean;
    /** #335: preserve unsuspended legacy bare member inference until the owner closes the window. */
    readonly canvasLegacyBareMembers: boolean;
    /**
     * Extra origins this host answers to as an OriginClaim audience, beyond
     * its card URL and the address a request arrives on (port-mapped or
     * proxied hosts name the URL peers dial).
     */
    readonly originClaimAudiences: string[];
    /**
     * #317: per-peer `X-API-Key`, keyed by the peer's origin. Sent instead of `apiKey` on requests to that peer,
     * and accepted on this host's peer faces only from a caller whose verified OriginClaim names that origin.
     * Never accepted on the control routes. Lets a public node link without holding the fleet key.
     */
    readonly linkKeys: Record<string, string>;
    /**
     * #19 D2: card-face sessionTeams excerpt exposure — 'full' | 'masked'
     * | 'off' (owner-level; default full). See the schema comment.
     */
    readonly exposureExcerpt: 'full' | 'masked' | 'off';
    /**
     * Override for the OriginClaim callerUrl anchor. Loopback-bound hosts
     * behind a pocket tunnel must name the card URL peers can actually
     * fetch (e.g. http://192.0.2.30:13080); empty uses the web server's
     * own address.
     */
    readonly originClaimUrl: string;
    /**
     * A port of A2A's own for other hosts and command-line clients, so that a login in front of DSH need not turn them away
     * (src/peer-door.ts). 0, the default, opens none.
     */
    readonly peerPort: number;
    /** The interface `peerPort` opens on. */
    readonly peerHost: string;
    /**
     * #787: per-peer OriginClaim callerUrl map. Keys are a target peer's
     * exact origin or exact mounted card URL; values are the local card URL
     * this host declares to that peer. Empty keeps the global originClaimUrl /
     * derived ownCardUrl for every peer. See src/origin-claim-by-peer.ts.
     */
    readonly originClaimByPeer: Record<string, string>;
    /**
     * Harness home slice for the node keypair and peer store; `''` (the
     * default) uses the process DSH home. The Ed25519 key lives at
     * `<home>/a2a/node-key.pem` and is generated on first announce; a
     * persisted key keeps the node's card identity stable across restarts.
     */
    readonly dshHome: string;
    /**
     * Agent-card validity. Announce re-signs at TTL/4 so three lost refreshes
     * still leave a live card; a node silent for one TTL disappears from every
     * peer's discovery without manual eviction.
     */
    readonly cardTtlMs: number;
    /**
     * Enable per-session A2A nodes: each live top-level session can join the
     * network explicitly — label `<session>-<agentId8>`, team
     * `<team>/<agentId8>`, node facts carrying the session title and a
     * recent-activity excerpt. Joining is opt-in through the sidebar control's
     * host routes; joined teams ride this node's card and dispatch through
     * its `/a2a/direct` endpoint.
     */
    readonly sessionNodes: boolean;
    /**
     * #990 / #1410: per-session wake exclude list: exact session IDs, or the short ID the plugin shows (8 hex, compared
     * without case; for an imported session, `import-<8hex>` or those 8 hex alone), matched by `isSessionWakeExcluded` in
     * wake-guard.ts. A session whose short ID is not 8 hex can be listed only by its full ID.
     * Listed sessions are never woken by what comes for them,
     * and do not raise `router-not-loaded` / `member-not-loaded` Superagent health alerts.
     * Empty by default (preserves existing behavior).
     */
    readonly wakeExcludeSessions: string[];
    /**
     * #990: on-disk compressed session log size warning threshold in MiB (`0` = disabled; default `50`).
     * Team router/member sessions at or above this threshold raise `session-log-oversized` in Superagent health
     * and appear in `NodeOps.status()` / `/__dsh_a2a/state` `sessionLogs` without reading log contents.
     */
    readonly sessionLogWarnMiB: number;
    /**
     * #990: aggregate compressed log warning threshold across all loaded sessions in MiB (`0` = disabled; default `100`).
     * Catches multi-session accumulation (e.g., 4×35 MiB loaded sessions = ~140 MiB compressed → ~800–1120 MiB V8 heap)
     * even when no single session crosses `sessionLogWarnMiB`.
     */
    readonly sessionLogTotalWarnMiB: number;
    /** #990: how many sessions are loaded at the same time (default 1, 0 means unlimited). */
    readonly wakeMaxConcurrent: number;
    /**
     * #990 P1: host memory ceiling in MiB for launching wakes (default `min(40% of host RAM, 75% of V8 heap_size_limit)`, 0 disables).
     * Admission checks both RSS plus process swap (when available on Linux) against `wakeMemoryBudgetMiB` and `heapUsed + estimated wake expansion`
     * against `min(wakeMemoryBudgetMiB, 85% of V8 heap_size_limit)`.
     */
    readonly wakeMemoryBudgetMiB: number;
    /**
     * #1416: how long an A2A follow-up must stay queued on an idle session before the state face lists it under
     * `parkedFollowups` (a host exit or Agent disposal leaves such an entry with no turn to take it).
     */
    readonly parkedFollowupGraceMs: number;
    /** Reception desks configured on this host; omitted or empty disables the desk routes. */
    readonly desks: DeskConfig[];
    /** Human-owned stable display labels keyed by full local session id; never a routing identity. */
    readonly seatNames: Record<string, unknown>;
    /**
     * Team scope (owner ruling 2026-11-18, simplify D3): ONE switch for both
     * halves — route dispatch checks caller↔target shared team membership
     * (S3), and the information tools disclose only joined teams (S5). Set
     * false for the open plane on both. Hot-applied by the owner panel.
     * The deprecated per-half keys (`teamScopeRouting` / `teamScopeInfo`) were
     * removed in #282 T1; if still present in config, they are ignored with a
     * boot warning while the host starts normally and only `teamScope` takes
     * effect.
     */
    readonly teamScope: boolean;
    /**
     * Peer boundary model (docs/design/peer-boundary-model.md) — connection
     * layer: an empty list keeps the historical open-referral posture; a
     * non-empty list admits a referral only when its host matches an entry
     * (exact host[:port], bare domain suffix, or full URL). Seeds from
     * `peers` are owner-configured and unaffected.
     */
    readonly peerAllowlist: string[];
    /**
     * Peer boundary model — connection layer: when false, referral URLs are
     * neither learned nor offered; the tracked set stays the configured seed
     * set for the lifetime of the config that named them.
     */
    readonly referralLearning: boolean;
    /**
     * v0.5.23 (async-stall): see the schema comment on asyncNudgeDelayMs.
     */
    readonly asyncNudgeDelayMs: number;
    /** gh#224: receipt-owing tasks one target may queue on this host before new deliveries are refused (0 = off). */
    readonly targetQueueCap: number;
    /**
     * How long the state route serves the cold-row id set from cache before
     * re-enumerating the persistence layer. The panel polls every 2s; the
     * default keeps one full enumeration per 5s instead of one per poll.
     */
    readonly stateColdRowsTtlMs: number;
    /**
     * Serve window for a verified peer card from the shared cache. Cards are
     * signed for days and re-signed at TTL/4, so 60s is semantically safe; a
     * peer that restarts with a fresh card is picked up on the next window.
     */
    readonly cardCacheTtlMs: number;
    /** Shorter window for unreachable/invalid cards, so a revived peer reappears quickly. */
    readonly cardCacheNegativeTtlMs: number;
    /**
     * Serve window for the panel\x27s remote rows. The refresh itself rides the
     * shared card cache, so this is pure sweep cadence: how often real
     * network activity happens while the panel polls every 2s.
     */
    readonly remoteRowsTtlMs: number;
    /**
     * `final` reply budget: how long an inbound direct route waits for the
     * session's next assistant message before answering with a timeout
     * notice. Without it a session that never idles (or never produces text)
     * leaves the caller hanging until `routeTimeoutMs` expires.
     */
    readonly flushTimeoutMs: number;
    /**
     * `a2a_route` execution budget: how long a call may plausibly wait for a
     * remote session's reply (default 30 minutes).
     */
    readonly routeTimeoutMs: number;
    /** How often a superagent team looks into its mailbox, in seconds. */
    readonly superagentA2aPollSeconds: number;
    /** How long one request to a peer may take, in milliseconds: the fetch of a card, or a direct route that waits for its answer. */
    readonly directSyncBudgetMs: number;
    /**
     * Age at which an unsettled async task auto-dead-letters (exits the owed
     * view, disarms the nudge, still settles on a late receipt). Default
     * 24h; the mesh anomaly suite injects sub-second windows to exercise the
     * dead-letter → revival lifecycle without wall-clock waits.
     */
    readonly taskStaleTtlMs: number;
}
/** Schemastery configuration for the A2A client plugin row. */
export declare const Config: s<Config>;
/**
 * #282 T1: names the deprecated per-half scope keys still present in a raw
 * configuration object (before schema stripping). The boot resolver ignores
 * them — `teamScope` alone decides — and warns with exactly this list, so a
 * config that still carries them is told so instead of silently changing.
 */
export declare function legacyTeamScopeKeys(raw: unknown): string[];
/**
 * #1410: whether `sessionId` matches `wakeExcludeSessions` (exact full session ID, 8-hex short ID, or `import-<8hex>`), as
 * the wake guard answers it (#1540).
 */
export declare function isWakeExcludedSession(sessionId: string, excludeSessions: readonly string[] | undefined): boolean;
