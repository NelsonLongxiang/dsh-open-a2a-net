/** The plugin row's configuration: the `Config` interface and its Schemastery schema (moved out of index.ts, #77). */
import { totalmem } from 'node:os';
import { getHeapStatistics } from 'node:v8';
import s from '@deepseek-ai/schemastery';
import { TASK_STALE_TTL_MS } from "./task-ledger.js";
import { DEFAULT_TARGET_QUEUE_CAP } from "./queue-guard.js";
import { computeDefaultWakeMemoryBudgetMiB, isSessionWakeExcluded } from "./wake-guard.js";
const defaultWakeMemoryBudgetMiB = computeDefaultWakeMemoryBudgetMiB(totalmem(), getHeapStatistics().heap_size_limit);
/** Schemastery configuration for the A2A client plugin row. */
export const Config = s.object({
    apiKey: s.string().default(''),
    rejectProxiedLoopbackControl: s.boolean().default(false),
    session: s.string().default(''),
    team: s.string().default('dsh'),
    /** S4 fix ③: host-side (agent-less) routing calls — audit them (default) or refuse outright. */
    gateAgentLessCalls: s.union(['audit', 'refuse']).default('audit'),
    settlementAuth: s.union(['off', 'observe', 'enforce']).default('observe'),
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
    // #990: unload the runtime of an idle session that joined. false is the rollback switch.
    superagentIdleUnload: s.boolean().default(true),
    superagentIdleUnloadMinutes: s.number().min(1).max(10_080).default(15),
    goalPickup: s.boolean().default(true),
    goalPickupOnRestart: s.boolean().default(false),
    ownerDeputyNeedsOwner: s.array(s.string()).default([]),
    // #967 S1: on by default; an explicit false keeps the old timestamp gate for one more version.
    superagentStructuredConsent: s.boolean().default(true),
    superagentProgressiveDisclosure: s.boolean().default(false),
    pairReceiverAutoAdmit: s.boolean().default(false),
    agentName: s.string().default('DeepSeek Harness A2A node'),
    peers: s.array(s.string()).default([]),
    delegates: s.array(s.object({ name: s.string(), url: s.string(), publicKey: s.string().default('') })).default([]),
    dshHome: s.string().default(''),
    sessionNodes: s.boolean().default(true),
    wakeExcludeSessions: s.array(s.string()).default([]),
    sessionLogWarnMiB: s.union([s.const(0), s.number().min(1)]).default(50),
    sessionLogTotalWarnMiB: s.union([s.const(0), s.number().min(1)]).default(100),
    wakeMaxConcurrent: s.number().min(0).default(1),
    wakeMemoryBudgetMiB: s.union([s.const(0), s.number().min(1)]).default(defaultWakeMemoryBudgetMiB),
    parkedFollowupGraceMs: s.number().min(0).default(60_000),
    desks: s.array(s.object({
        name: s.string(),
        title: s.string(),
        folder: s.string(),
        provider: s.string(),
        model: s.string(),
        effort: s.string(),
    })).default([]),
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
    exposureExcerpt: s.union(['full', 'masked', 'off']).default('full'),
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
     * OriginClaim unbound window: closed by default since #64 step 2 (false) —
     * signs and accepts the audience-bound form only; unbound-only v1 envelopes
     * reject with `unbound-closed`. See docs/protocol/delivery-origin-auth.md §2.1.
     * Rollback without code change: set `originClaimUnboundWindow: true`.
     */
    originClaimUnboundWindow: s.boolean().default(false),
    /** #1477 C-min (O5 A): pinned-key OriginClaim verification for paired hosts; off by default, hot. */
    originClaimPinnedKeys: s.boolean().default(false),
    canvasLegacyBareMembers: s.boolean().default(true),
    /** Extra OriginClaim audience origins (port-mapped/proxied hosts). */
    originClaimAudiences: s.array(s.string()).default([]),
    linkKeys: s.dict(s.string()).default({}),
    /** OriginClaim callerUrl override for pocket-tunneled hosts; '' = auto. */
    originClaimUrl: s.string().default(''),
    /** A port of A2A's own beside the host's web server; 0 = none. */
    peerPort: s.number().step(1).min(0).max(65_535).default(0),
    peerHost: s.string().default('0.0.0.0'),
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
    superagentA2aPollSeconds: s.number().min(0.05).max(3600).default(15),
    directSyncBudgetMs: s.number().min(50).max(120_000).default(15_000),
    taskStaleTtlMs: s.number().default(TASK_STALE_TTL_MS),
}).default({});
/**
 * #282 T1: names the deprecated per-half scope keys still present in a raw
 * configuration object (before schema stripping). The boot resolver ignores
 * them — `teamScope` alone decides — and warns with exactly this list, so a
 * config that still carries them is told so instead of silently changing.
 */
export function legacyTeamScopeKeys(raw) {
    const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    return ['teamScopeRouting', 'teamScopeInfo'].filter((k) => o[k] !== undefined);
}
/**
 * #1410: whether `sessionId` matches `wakeExcludeSessions` (exact full session ID, 8-hex short ID, or `import-<8hex>`), as
 * the wake guard answers it (#1540).
 */
export function isWakeExcludedSession(sessionId, excludeSessions) {
    return isSessionWakeExcluded(sessionId, excludeSessions);
}
