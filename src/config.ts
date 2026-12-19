/** The plugin row's configuration: the `Config` interface and its Schemastery schema (moved out of index.ts, #77). */
import { totalmem } from 'node:os'
import { getHeapStatistics } from 'node:v8'
import s from '@deepseek-ai/schemastery'
import { TASK_STALE_TTL_MS } from './task-ledger.ts'
import { DEFAULT_TARGET_QUEUE_CAP } from './queue-guard.ts'
import type { SettlementMode } from './task-auth.ts'
import { computeDefaultWakeMemoryBudgetMiB, type WakeOverLimitPolicy } from './wake-guard.ts'

const defaultWakeMemoryBudgetMiB = computeDefaultWakeMemoryBudgetMiB(totalmem(), getHeapStatistics().heap_size_limit)

/** One signed zone delegation published on this node's agent card. */
export interface DelegateConfig {
  /** The delegated name; resolves zone-relatively at route time. */
  readonly name: string
  /** Base URL of the zone the name resolves in. */
  readonly url: string
  /** Base64 SPKI DER binding to the target zone's card key; `''` leaves the delegation unbound. */
  readonly publicKey: string
}

/** Deployment-varying A2A node facts; every field has a declared default. */
export interface Config {
  /** `X-API-Key` value sent on peer requests and required by the control routes; empty disables the header. */
  readonly apiKey: string
  /** Exclude proxy-shaped requests from socket-only control trust. */
  readonly rejectProxiedLoopbackControl?: boolean
  /**
   * This node's caller label. `''` (the default) derives `dsh-host-<8 hex>`
   * from a per-home node id created on first use, so two deployments mounting
   * defaults do not collide while a persisted home keeps the label stable
   * across restarts.
   */
  readonly session: string
  /** Team name this node exposes for direct routing. */
  readonly team: string
  /** S4 fix 3: audit (default) or refuse host-side (agent-less) routing calls. */
  readonly gateAgentLessCalls: 'audit' | 'refuse'
  /** #114 S4: settlement authorization — off, observe (record would-refuse, settle as before), enforce. */
  readonly settlementAuth: SettlementMode
  /**
   * Publish this node's `/.well-known/agent-card.json` on the shared web
   * server (peer discovery). Requires the web server in the composition;
   * the card carries this node's team, capabilities, referral list, and
   * joined session teams so peers find it without a central directory.
   */
  readonly announce: boolean
  /**
   * gh#193: send nothing to any peer. Every outbound peer request — card
   * reads, directory sweeps, routes, log reads, canvas pings and canvas-op
   * relays — goes through one fetch that refuses while this is on, so a
   * test host stays dark even with learned peers in `a2a/peers.json`
   * (which is left untouched). Inbound faces keep answering. Default false.
   */
  readonly isolated: boolean
  /** Forward online local CLI deliveries one hop after a local miss. Default on from 0.6.38; explicit false opts out. */
  readonly forwardDirect: boolean
  /** Explain which canvas relationship the sender should check after a scope refusal. Default false. */
  readonly forwardDirectScopeHint: boolean
  /** Observer ruling 2026-11-23: at most this many progress receipts per owed task skip team-scope as receipts of an admitted task. */
  readonly receiptBypassProgressMax: number
  /** Observer ruling 2026-11-23: the shortest gap between two such progress receipts. */
  readonly receiptBypassProgressIntervalMs: number
  /** #853 re-review: at most this many distinct attention questions per owed task skip team-scope as receipts of an admitted task. */
  readonly receiptBypassAttentionMax: number
  /**
   * superagent design v4: run superagent's domain engine in this host (router, Sources, tickets). On by default and idle
   * until the owner binds a canvas team and names its router in the workbench; `false` turns it off.
   */
  readonly superagent?: boolean
  /**
   * #961 S1: keep team role and rule definitions in a resident system-prompt section (`a2a:team-role`, order 8900)
   * and omit those repeated definition lines from ticket cards. Default false (opt-in).
   */
  readonly superagentTeamRoleInPrompt: boolean
  /** #1308: days ended work stays in a team's superagent state document before it is moved to the per-day archive; 0 keeps all. */
  readonly superagentStateKeepDays: number
  /** #1420 slice 2b: what the hourly pass over ticket work directories does: off, report (lists what it would do), act. */
  readonly superagentTicketDirRetire: 'off' | 'report' | 'act'
  /** #1420 slice 2c: what that pass does with rebuildable middleware and the tmp/ of ended tickets: off, report, act. */
  readonly superagentTicketDirPurge: 'off' | 'report' | 'act'
  /** #990 Slice 1: opt-in periodic in-place reset policy for long-running local member sessions; default off (read-only candidate evaluation in Slice 1). */
  readonly superagentMemberSessionResetEnabled: boolean
  /** #990 Slice 2: opt-in execution switch for eligible member session resets via `@local/dsh-session-inplace-reset >= 0.13.8`; requires `superagentMemberSessionResetEnabled: true`; default off. */
  readonly superagentMemberSessionResetExecute: boolean
  /** #990 Slice 1: log-size threshold (MiB) for member session reset eligibility; 0 disables size trigger. */
  readonly superagentMemberSessionResetLogMiB: number
  /** #990 Slice 1: session age threshold (hours) for member session reset eligibility; 0 disables age trigger. */
  readonly superagentMemberSessionResetMaxAgeHours: number
  /**
   * #990 rollback switch for idle-member unload. `false` keeps every loaded member resident.
   * `DSH_SUPERAGENT_IDLE_UNLOAD=0` forces the same switch off without editing config.
   */
  readonly superagentIdleUnload: boolean
  /** #990: hours a local member must be idle, with no in-flight work, before its runtime is unloaded. Default 4. */
  readonly superagentIdleUnloadHours: number
  /**
   * #1408: when a team handover (an assignment, an input, a candidate card for a cold router, a remote team's work
   * for a served member) finds the session joined but not loaded, wake it and let the team's retry deliver once it is
   * up, instead of failing until something else loads it. For hosts that run with `wakeJoinedOnBoot` and
   * `wakeReconcile` off. Default false: the handover fails as before and the health check reports the seat.
   */
  readonly superagentWakeColdMembers?: boolean
  /**
   * #967 G2/G3: require explicit browser owner UI confirmation bound to the proposal content hash before
   * `superagent_blueprint_apply`, `superagent_issue_file`, `superagent_rules_apply`, or `a2a_member_rules_apply` runs.
   * Off by default (`false`) so existing timestamp-gate deployments keep their current behavior.
   */
  readonly superagentStructuredConsent?: boolean
  /** #909 S4w: register the single `a2a` entry (help + domain/action) next to the legacy tools; default off. */
  readonly superagentProgressiveDisclosure?: boolean
  /** #838 S2b: allow the receiving host's browser owner to auto-admit the paired blueprint's named host member on `accept`; default off. */
  readonly pairReceiverAutoAdmit?: boolean
  /** Human-facing name published on the agent card. */
  readonly agentName: string
  /**
   * Base URLs of seed peer nodes. `a2a_teams` lists teams discovered from
   * the peers' agent cards and `a2a_route` connects to the owning peer's
   * `/a2a/direct` endpoint. The list is a seed set: referral URLs learned
   * from fetched cards join a bounded, quality-scored peer store persisted
   * at `<dsh-home>/a2a/peers.json`.
   */
  readonly peers: string[]
  /**
   * Zone delegation records published (signed) on this node's agent card:
   * each entry publishes `name` as resolvable in the zone at `url`, so a
   * route for `name` walks the delegation chain (at most 5 hops, cycles
   * fail closed).
   */
  readonly delegates: DelegateConfig[]
  /**
   * gh#9+gh#10 OriginClaim window (docs/protocol/delivery-origin-auth.md §4):
   * closed by default since #64 step 1 (false). While an operator opens it
   * (true), a delivery/log request with NO envelope still
   * walks N3 admission and increments the legacyInbound warn metric; when
   * the operator closes it (post fleet flip), an absent envelope rejects
   * `untrusted-origin` — same code as a failed signature (M1: a
   * self-asserted already-linked name must not pass on shape alone).
   */
  readonly originClaimWindow: boolean
  /**
   * OriginClaim unbound window (docs/protocol/delivery-origin-auth.md §2.1):
   * while true (default), this host also signs the legacy unbound form and
   * accepts a peer's unbound-only envelope (counted as unboundInbound);
   * closed, it signs and accepts the audience-bound form only.
   */
  readonly originClaimUnboundWindow: boolean
  /** #335: preserve unsuspended legacy bare member inference until the owner closes the window. */
  readonly canvasLegacyBareMembers: boolean
  /**
   * Extra origins this host answers to as an OriginClaim audience, beyond
   * its card URL and the address a request arrives on (port-mapped or
   * proxied hosts name the URL peers dial).
   */
  readonly originClaimAudiences: string[]
  /**
   * #317: per-peer `X-API-Key`, keyed by the peer's origin. Sent instead of `apiKey` on requests to that peer,
   * and accepted on this host's peer faces only from a caller whose verified OriginClaim names that origin.
   * Never accepted on the control routes. Lets a public node link without holding the fleet key.
   */
  readonly linkKeys: Record<string, string>
  /**
   * #19 D2: card-face sessionTeams excerpt exposure — 'full' | 'masked'
   * | 'off' (owner-level; default full). See the schema comment.
   */
  readonly exposureExcerpt: 'full' | 'masked' | 'off'
  /**
   * Override for the OriginClaim callerUrl anchor. Loopback-bound hosts
   * behind a pocket tunnel must name the card URL peers can actually
   * fetch (e.g. http://192.0.2.30:13080); empty uses the web server's
   * own address.
   */
  readonly originClaimUrl: string
  /**
   * #787: per-peer OriginClaim callerUrl map. Keys are a target peer's
   * exact origin or exact mounted card URL; values are the local card URL
   * this host declares to that peer. Empty keeps the global originClaimUrl /
   * derived ownCardUrl for every peer. See src/origin-claim-by-peer.ts.
   */
  readonly originClaimByPeer: Record<string, string>
  /**
   * Harness home slice for the node keypair and peer store; `''` (the
   * default) uses the process DSH home. The Ed25519 key lives at
   * `<home>/a2a/node-key.pem` and is generated on first announce; a
   * persisted key keeps the node's card identity stable across restarts.
   */
  readonly dshHome: string
  /**
   * Agent-card validity. Announce re-signs at TTL/4 so three lost refreshes
   * still leave a live card; a node silent for one TTL disappears from every
   * peer's discovery without manual eviction.
   */
  readonly cardTtlMs: number
  /**
   * Enable per-session A2A nodes: each live top-level session can join the
   * network explicitly — label `<session>-<agentId8>`, team
   * `<team>/<agentId8>`, node facts carrying the session title and a
   * recent-activity excerpt. Joining is opt-in through the sidebar control's
   * host routes; joined teams ride this node's card and dispatch through
   * its `/a2a/direct` endpoint.
   */
  readonly sessionNodes: boolean
  /**
   * Prewarm every cold joined session's agent after the plugin mounts (dev
   * boxes and always-on collaboration hosts that restart often: the network
   * state returns without opening each session). Each wake materializes a
   * full agent — a main-thread log replay — so the prewarm is deferred,
   * foreground-yielding, and cancellable (see `wakePrewarmDelayMs` /
   * `wakePrewarmQuietMs`); the default stays off for deployments that would
   * rather pay on demand (wake-on-route and the sidebar's wake button remain
   * available either way).
   */
  readonly wakeJoinedOnBoot: boolean
  /**
   * Idle delay between loader settlement and the first boot prewarm wake:
   * boot traffic gets a clear window before any log replay starts. `0`
   * restores the old fire-at-settle behavior.
   */
  readonly wakePrewarmDelayMs: number
  /**
   * Foreground quiet window: a wake/route demand inside this window (or any
   * outbound route still in flight) postpones the next prewarm step. Panel
   * polls never count. `0` disables the yield.
   */
  readonly wakePrewarmQuietMs: number
  /**
   * Pause between consecutive boot prewarm wakes. Each wake replays a full
   * session log — the zstd decode yields the event loop only every 500ms —
   * so unbounded concurrent wakes of several huge logs starve every request
   * for tens of seconds after a restart. The serial queue with this pause
   * keeps the preheat while capping decode saturation, and wake-on-route
   * never waits on this queue.
   */
  readonly wakeBootStaggerMs: number
  /**
   * F8: continuous desired-state reconciliation. The boot prewarm is a
   * one-shot queue; the reconciler re-derives the due set every tick and
   * wakes one cold intent per pass — covering post-boot drift, failed
   * wakes, and gateways that mounted late. Default on.
   */
  readonly wakeReconcile: boolean
  /** Cadence between reconciliation ticks (floored at 50ms). */
  readonly wakeReconcileIntervalMs: number
  /** First-retry delay after a failed reconcile wake; doubles per attempt. */
  readonly wakeReconcileBackoffBaseMs: number
  /** Backoff ceiling; corrupt-log rows park as needs-repair and never retry. */
  readonly wakeReconcileMaxBackoffMs: number
  /**
   * #990 / #1410: per-session wake exclude list (exact session IDs or 8-hex short IDs).
   * Listed sessions are never woken by `wakeJoinedOnBoot`, `wakeReconcile`, or on-demand route wake,
   * and do not raise `router-not-loaded` / `member-not-loaded` Superagent health alerts.
   * Empty by default (preserves existing behavior).
   */
  readonly wakeExcludeSessions: string[]
  /**
   * #990: on-disk compressed session log size warning threshold in MiB (`0` = disabled; default `50`).
   * Team router/member sessions at or above this threshold raise `session-log-oversized` in Superagent health
   * and appear in `NodeOps.status()` / `/__dsh_a2a/state` `sessionLogs` without reading log contents.
   */
  readonly sessionLogWarnMiB: number
  /**
   * #990: aggregate compressed log warning threshold across all loaded sessions in MiB (`0` = disabled; default `100`).
   * Catches multi-session accumulation (e.g., 4×35 MiB loaded sessions = ~140 MiB compressed → ~800–1120 MiB V8 heap)
   * even when no single session crosses `sessionLogWarnMiB`.
   */
  readonly sessionLogTotalWarnMiB: number
  /**
   * #990: maximum on-disk session log size in MiB for automatic/route wake (default 50, 0 disables).
   * Larger logs are handled per wakeOverLimitPolicy.
   */
  readonly wakeMaxLogMiB: number
  /** #990: oversized log policy. Queue holds background wakes until admission recovers and refuses immediate routing. */
  readonly wakeOverLimitPolicy: WakeOverLimitPolicy
  /** #990: simultaneous session materializations across all wake paths (default 1, 0 means unlimited). */
  readonly wakeMaxConcurrent: number
  /**
   * #990 P1: host memory ceiling in MiB for launching wakes (default `min(40% of host RAM, 75% of V8 heap_size_limit)`, 0 disables).
   * Admission checks both RSS plus process swap (when available on Linux) against `wakeMemoryBudgetMiB` and `heapUsed + estimated wake expansion`
   * against `min(wakeMemoryBudgetMiB, 85% of V8 heap_size_limit)`.
   */
  readonly wakeMemoryBudgetMiB: number
  /**
   * #1416: how long an A2A follow-up must stay queued on an idle session before the state face lists it under
   * `parkedFollowups` (a host exit or Agent disposal leaves such an entry with no turn to take it).
   */
  readonly parkedFollowupGraceMs: number
  /** Human-owned stable display labels keyed by full local session id; never a routing identity. */
  readonly seatNames: Record<string, unknown>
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
  readonly teamScope: boolean
  /**
   * Peer boundary model (docs/design/peer-boundary-model.md) — connection
   * layer: an empty list keeps the historical open-referral posture; a
   * non-empty list admits a referral only when its host matches an entry
   * (exact host[:port], bare domain suffix, or full URL). Seeds from
   * `peers` are owner-configured and unaffected.
   */
  readonly peerAllowlist: string[]
  /**
   * Peer boundary model — connection layer: when false, referral URLs are
   * neither learned nor offered; the tracked set stays the configured seed
   * set for the lifetime of the config that named them.
   */
  readonly referralLearning: boolean

  /**
   * v0.5.23 (async-stall): see the schema comment on asyncNudgeDelayMs.
   */
  readonly asyncNudgeDelayMs: number
  /** gh#224: receipt-owing tasks one target may queue on this host before new deliveries are refused (0 = off). */
  readonly targetQueueCap: number
  /**
   * How long the state route serves the cold-row id set from cache before
   * re-enumerating the persistence layer. The panel polls every 2s; the
   * default keeps one full enumeration per 5s instead of one per poll.
   */
  readonly stateColdRowsTtlMs: number
  /**
   * Serve window for a verified peer card from the shared cache. Cards are
   * signed for days and re-signed at TTL/4, so 60s is semantically safe; a
   * peer that restarts with a fresh card is picked up on the next window.
   */
  readonly cardCacheTtlMs: number
  /** Shorter window for unreachable/invalid cards, so a revived peer reappears quickly. */
  readonly cardCacheNegativeTtlMs: number
  /**
   * Serve window for the panel\x27s remote rows. The refresh itself rides the
   * shared card cache, so this is pure sweep cadence: how often real
   * network activity happens while the panel polls every 2s.
   */
  readonly remoteRowsTtlMs: number
  /**
   * `final` reply budget: how long an inbound direct route waits for the
   * session's next assistant message before answering with a timeout
   * notice. Without it a session that never idles (or never produces text)
   * leaves the caller hanging until `routeTimeoutMs` expires.
   */
  readonly flushTimeoutMs: number
  /**
   * `a2a_route` execution budget: how long a call may plausibly wait for a
   * remote session's reply (default 30 minutes).
   */
  readonly routeTimeoutMs: number
  /**
   * Age at which an unsettled async task auto-dead-letters (exits the owed
   * view, disarms the nudge, still settles on a late receipt). Default
   * 24h; the mesh anomaly suite injects sub-second windows to exercise the
   * dead-letter → revival lifecycle without wall-clock waits.
   */
  readonly taskStaleTtlMs: number
}

type ParsedConfig = Omit<Config, 'wakeMaxLogMiB' | 'wakeOverLimitPolicy'>
  & Partial<Pick<Config, 'wakeMaxLogMiB' | 'wakeOverLimitPolicy'>>

/** Schemastery configuration for the A2A client plugin row. */
// The outer intersection retains undeclared legacy keys as the original object schema did.
export const Config: s<Config> = s.intersect([s.transform<s<ParsedConfig>, Config>(s.object({
  apiKey: s.string().default(''),
  rejectProxiedLoopbackControl: s.boolean().default(false),
  session: s.string().default(''),
  team: s.string().default('dsh'),
  /** S4 fix ③: host-side (agent-less) routing calls — audit them (default) or refuse outright. */
  gateAgentLessCalls: s.union(['audit', 'refuse'] as const).default('audit'),
  settlementAuth: s.union(['off', 'observe', 'enforce'] as const).default('observe'),
  announce: s.boolean().default(false),
  isolated: s.boolean().default(false),
  forwardDirect: s.boolean().default(true),
  forwardDirectScopeHint: s.boolean().default(false),
  receiptBypassProgressMax: s.number().default(20),
  receiptBypassProgressIntervalMs: s.number().default(60_000),
  receiptBypassAttentionMax: s.number().default(20),
  superagent: s.boolean().default(true),
  superagentTeamRoleInPrompt: s.boolean().default(false),
  /**
   * #1308: days an ended entry stays in a team's superagent state document before it is moved to the per-day archive
   * (`<team>/archive/state-<day>.jsonl`). The document only grew before (18.6 MB in a day on one node; the host ran
   * out of heap parsing it at boot). Ended, closed and expired work older than this leaves the document at boot and once
   * an hour; anything open, undelivered, running or pending stays whatever its age. `0` keeps everything.
   */
  // A keep window under one day is refused by the planner (RETENTION_MIN_MS), which would leave a host warning hourly and
  // doing nothing; 0 is the only way to switch the cut off, and it means off.
  superagentStateKeepDays: s.union([s.const(0), s.number().min(1)]).default(2),
  /**
   * #1420 slice 2b: retire each ticket's work directory 24 hours after its ticket ended (docs/design/superagent-ticket-dirs.md).
   * `report` (default) lists what a pass would do in the ticket-dirs view and admin state and changes nothing; `act` does
   * it: a clean, pushed worktree is removed, an empty directory deleted, content outside a2a-tickets moved into it, and the
   * end written into ticket.json. Only on a host that can see its processes (Linux /proc) is anything removed or moved.
   */
  superagentTicketDirRetire: s.union([s.const('off'), s.const('report'), s.const('act')]).default('report'),
  /**
   * #1420 slice 2c: in that pass, empty what an ended ticket's work directory no longer needs (docs/design/superagent-ticket-dirs.md):
   * its rebuildable middleware (node_modules, virtual environments, caches) and the scratch in its own tmp/, where documents,
   * data, images, archives and directories named like evidence or reports stay. `report` (default) lists the targets in the
   * ticket-dirs view and admin state; `act` removes them. On the same conditions as a removal there, and nothing when the
   * retirement pass is off.
   */
  superagentTicketDirPurge: s.union([s.const('off'), s.const('report'), s.const('act')]).default('report'),
  // #990 Slice 1/2: opt-in member session in-place reset thresholds and execution switch (both default off).
  superagentMemberSessionResetEnabled: s.boolean().default(false),
  superagentMemberSessionResetExecute: s.boolean().default(false),
  superagentMemberSessionResetLogMiB: s.union([s.const(0), s.number().min(5)]).default(0),
  superagentMemberSessionResetMaxAgeHours: s.union([s.const(0), s.number().min(1)]).default(0),
  // #990: unload an idle local member runtime. false is the rollback switch. Hours default to 4 (1..168).
  superagentIdleUnload: s.boolean().default(true),
  superagentIdleUnloadHours: s.number().min(1).max(168).default(4),
  // #1408: wake a joined-but-cold seat a team handover finds (opt-in; default off keeps the handover failing as before).
  superagentWakeColdMembers: s.boolean().default(false),
  // #967 S1: on by default; an explicit false keeps the old timestamp gate for one more version.
  superagentStructuredConsent: s.boolean().default(true),
  superagentProgressiveDisclosure: s.boolean().default(false),
  pairReceiverAutoAdmit: s.boolean().default(false),
  agentName: s.string().default('DeepSeek Harness A2A node'),
  peers: s.array(s.string()).default([]),
  delegates: s.array(s.object({ name: s.string(), url: s.string(), publicKey: s.string().default('') })).default([]),
  dshHome: s.string().default(''),
  sessionNodes: s.boolean().default(true),
  wakeJoinedOnBoot: s.boolean().default(false),
  wakePrewarmDelayMs: s.number().default(10_000),
  wakePrewarmQuietMs: s.number().default(5_000),
  wakeBootStaggerMs: s.number().default(3_000),
  wakeReconcile: s.boolean().default(true),
  wakeReconcileIntervalMs: s.number().default(60_000),
  wakeReconcileBackoffBaseMs: s.number().default(5_000),
  wakeReconcileMaxBackoffMs: s.number().default(600_000),
  wakeExcludeSessions: s.array(s.string()).default([]),
  sessionLogWarnMiB: s.union([s.const(0), s.number().min(1)]).default(50),
  sessionLogTotalWarnMiB: s.union([s.const(0), s.number().min(1)]).default(100),
  wakeMaxLogMiB: s.union([s.const(0), s.number().min(1)]),
  wakeOverLimitPolicy: s.union([s.const('queue'), s.const('skip'), s.const('defer')]),
  wakeMaxConcurrent: s.number().min(0).default(1),
  wakeMemoryBudgetMiB: s.union([s.const(0), s.number().min(1)]).default(defaultWakeMemoryBudgetMiB),
  parkedFollowupGraceMs: s.number().min(0).default(60_000),
  seatNames: s.dict(s.any()).default({}),
  /**
   * S3 (phase-2 default, owner ruling 2026-09-01): route dispatch checks
   * caller↔target shared team membership before addressing — a session
   * with no declared team has no network (the unteamed-peer defect the
   * owner reproduced on 4080 and locally). Fleet compatibility rides the
   * roster capability flag (0.5.44 cards advertise roster:true; older
   * peers read as legacy). Set false to restore the open outbound seam.
   */
  /** One team-scope switch for routing and information (owner ruling 2026-11-18); default on. #282 T1: the deprecated per-half keys are gone. */
  teamScope: s.boolean().default(true),
  /**
   * S5 (default-on, owner directive 2026-10-20): the information-plane
   * tools answer from the joined-team scope only — a2a_teams lists
   * [this host] rows plus peer rows serving a joined team (note field
   * explains the scope); a2a_status narrows peers / in-flight / activity
   * to that scope (local traffic and idempotency aggregates stay);
   * a2a_probe sweeps serving peers and refuses a single URL whose
   * verified card cannot prove service. A host whose nodes declare no
   * teams keeps host-internal facts only. Set false to restore
   * fleet-wide disclosure.
   */

  /**
   * Peer boundary model — connection layer: an empty list keeps the
   * historical open-referral posture; a non-empty list admits a referral
   * only when its host matches an entry (exact host[:port], bare domain
   * suffix, or full URL). Seeds from `peers` are owner-configured and
   * unaffected.
   */
  peerAllowlist: s.array(s.string()).default([]),

  /**
   * Peer boundary model — connection layer: when false, referral URLs are
   * neither learned nor offered; the tracked set stays the configured seed
   * set for the lifetime of the config that named them.
   */
  referralLearning: s.boolean().default(true),

  /**
   * #19 D2 (ruling final, owner-level knob): how much of a session team's
   * activity EXCERPT the card face publishes in sessionTeams descriptions.
   * 'full' (default) keeps the verbatim tail excerpt; 'masked' truncates
   * to a shape-only prefix; 'off' omits the description field entirely.
   * Titles and team handles stay in every tier — the knob is the excerpt,
   * not the listing.
   */
  exposureExcerpt: s.union(['full', 'masked', 'off'] as const).default('full'),

  /**
   * gh#9+gh#10 OriginClaim window: absent envelopes still walk N3 during
   * the window (counted as legacyInbound); closing it rejects them like
   * failed signatures. See docs/protocol/delivery-origin-auth.md §4.
   * #64 (owner ruling 2026-11-17, step 1 of 2): closed by default — every
   * CLI signs since #135 and legacyInbound has read 0 since 2026-11-04. An
   * operator reopens it with `originClaimWindow: true`.
   */
  originClaimWindow: s.boolean().default(false),
  /**
   * OriginClaim unbound window: also sign/accept the legacy envelope that
   * names no audience (counted as unboundInbound); closing it leaves the
   * audience-bound form only. See docs/protocol/delivery-origin-auth.md §2.1.
   */
  originClaimUnboundWindow: s.boolean().default(true),
  canvasLegacyBareMembers: s.boolean().default(true),
  /** Extra OriginClaim audience origins (port-mapped/proxied hosts). */
  originClaimAudiences: s.array(s.string()).default([]),
  linkKeys: s.dict(s.string()).default({}),
  /** OriginClaim callerUrl override for pocket-tunneled hosts; '' = auto. */
  originClaimUrl: s.string().default(''),
  /** #787: target peer → local claim URL; ''/absent keeps the global callerUrl. */
  originClaimByPeer: s.dict(s.string()).default({}),

  /**
   * v0.5.23 (async-stall): delay before a delivered-but-unconsumed async
   * route re-wakes its target with a one-line nudge (defect
   * t-mt6nd0sq-hxuhj6). 0 disables the nudge entirely.
   */
  asyncNudgeDelayMs: s.number().default(120_000),
  /** gh#224: at most this many receipt-owing tasks queue for one target; the next is refused (-32009). 0 disables. */
  targetQueueCap: s.number().default(DEFAULT_TARGET_QUEUE_CAP),
  stateColdRowsTtlMs: s.number().default(5_000),
  cardCacheTtlMs: s.number().default(60_000),
  cardCacheNegativeTtlMs: s.number().default(30_000),
  remoteRowsTtlMs: s.number().default(15_000),
  cardTtlMs: s.number().default(172_800_000),
  flushTimeoutMs: s.number().default(300_000),
  routeTimeoutMs: s.number().default(1_800_000),
  taskStaleTtlMs: s.number().default(TASK_STALE_TTL_MS),
}), config => ({
  ...config,
  wakeMaxLogMiB: config.wakeMaxLogMiB ?? 50,
  // A configured log cap with no policy historically meant skip.
  wakeOverLimitPolicy: config.wakeOverLimitPolicy ?? (config.wakeMaxLogMiB == null ? 'queue' : 'skip'),
}), true)]).default({})

/**
 * #282 T1: names the deprecated per-half scope keys still present in a raw
 * configuration object (before schema stripping). The boot resolver ignores
 * them — `teamScope` alone decides — and warns with exactly this list, so a
 * config that still carries them is told so instead of silently changing.
 */
export function legacyTeamScopeKeys(raw: unknown): string[] {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  return (['teamScopeRouting', 'teamScopeInfo'] as const).filter((k) => o[k] !== undefined)
}

const WAKE_EXCLUDE_SHORT_HEX_RE = /^[0-9a-f]{8}$/i
const WAKE_EXCLUDE_IMPORT_HEX_RE = /^import-[0-9a-f]{8}$/i

function wakeExcludeShortIds(sessionId: string): readonly string[] {
  const bare = sessionId.replace(/^session-/, '')
  const imported = bare.match(/^import-([0-9a-fA-F]+)/)
  const out: string[] = []
  if (imported !== null) {
    const short = imported[1]!.slice(0, 8).toLowerCase()
    out.push(short, `import-${short}`)
  }
  const bareHex = bare.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase()
  if (bareHex !== '') out.push(bareHex)
  const rawHex = sessionId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase()
  if (rawHex !== '' && rawHex !== bareHex) out.push(rawHex)
  return out
}

/**
 * #1410: whether `sessionId` matches `wakeExcludeSessions` (exact full session ID, 8-hex short ID, or `import-<8hex>`).
 */
export function isWakeExcludedSession(sessionId: string, excludeSessions: readonly string[] | undefined): boolean {
  if (excludeSessions === undefined || excludeSessions.length === 0) return false
  const shorts = wakeExcludeShortIds(sessionId)
  for (const raw of excludeSessions) {
    if (typeof raw !== 'string') continue
    const entry = raw.trim()
    if (entry === '') continue
    if (entry === sessionId) return true
    if ((WAKE_EXCLUDE_SHORT_HEX_RE.test(entry) || WAKE_EXCLUDE_IMPORT_HEX_RE.test(entry)) && shorts.includes(entry.toLowerCase())) return true
  }
  return false
}
