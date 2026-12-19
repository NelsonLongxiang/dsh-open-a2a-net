/**
 * #909 Slice 0 (S0) foundation: closed canonical manifest (`a2a-tools/1`), L1 root envelope definition,
 * legacy-alias description template, and capability-level block/grant normalization.
 *
 * This module decouples canonical capability identity from model-visible display names without
 * registering the `a2a` root tool or changing any currently exposed tool surface (S1/S2 enroll
 * concrete pilot handlers onto this manifest).
 *
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/tool-manifest
 */
import { TEAM_TOOLS, blockableTool, roleToolRefusal, type Role } from './role-tools.ts'

/** Fixed dispatch contract exposed in `help` responses and internal action records (never a caller-chosen field). */
export const A2A_DISPATCH_CONTRACT = 'a2a-tools/1' as const
/** Candidate single-entry tool name (#909 §2.1). */
export const A2A_ROOT_TOOL_NAME = 'a2a' as const
/** Local manifest revision pinned to the 48-tool baseline documented in docs/design/909-a2a-tool-progressive-disclosure.md. */
export const A2A_MANIFEST_REVISION = '2026-12-04-48' as const

/** Hard payload budgets from #909 §2.1 & §4.3. */
export const A2A_BUDGETS = Object.freeze({
  rootDescriptionChars: 160,
  rootDefinitionBytes: 700,
  legacyAliasChars: 58,
  helpRootChars: 1_500,
  helpDomainChars: 2_500,
  helpActionChars: 6_000,
  helpOpChars: 4_000,
})

/** Candidate L1 root tool definition (145 Unicode code points / 530 compact UTF-8 bytes; #909 §2.1). */
export const A2A_ROOT_TOOL_DEFINITION = Object.freeze({
  name: A2A_ROOT_TOOL_NAME,
  description: 'A2A actions for this session. Start with action=help; ask for a domain or action. The host checks role and existing approval gates on every call.',
  parameters: Object.freeze({
    type: 'object' as const,
    properties: Object.freeze({
      domain: Object.freeze({ type: 'string' as const, description: 'Domain from this session help.' }),
      action: Object.freeze({ type: 'string' as const, description: 'help or an action this session may use.' }),
      params: Object.freeze({ type: 'object' as const, description: 'Parameters from action help.', additionalProperties: true as const }),
    }),
    required: Object.freeze(['action'] as const),
    additionalProperties: false as const,
  }),
})

/** Compact legacy-alias description used during release R compatibility window (#909 §3). */
export function legacyAliasDescription(domain: string, action: string): string {
  return `Legacy alias: a2a ${domain}/${action}; help for params.`
}

/** Rewrites a legacy tool's full description to its alias when progressive disclosure is on (identity when off). */
export type DescriptionAlias = (capabilityId: string, full: string) => string

/** Root/transport names that `tool/request` must refuse BEFORE `already-yours` (#909 §2.3 B2). */
export const ROOT_GRANT_REFUSED_NAMES: ReadonlySet<string> = new Set([A2A_ROOT_TOOL_NAME, 'run_code'])

/** Whether `name` is a blanket root/transport tool name refused for grant or blanket block. */
export function isRootGrantRefusedName(name: string): boolean {
  return ROOT_GRANT_REFUSED_NAMES.has(name)
}

/** Taint/provenance classification matching `src/node-self.ts` A2A_READ_TOOLS + outbound-body carriers (#909 §2.3 B1). */
export type PeerContentClass = 'local' | 'remote-capable' | 'outbound-body'

export type PilotWave = 's1-blueprint' | 's2-ticket' | 's3-core' | 's4-team' | 's5-high-risk'

export interface CanonicalActionEntry {
  /** Stable internal capability ID (retains the original legacy tool name even after legacy alias retirement). */
  readonly capabilityId: string
  readonly domain: string
  readonly action: string
  /** Original legacy tool name (1:1 tombstone mapping after retirement). */
  readonly legacyName: string
  /** Short 1-line summary shown in L2 domain help. */
  readonly summary: string
  /** Whether the capability is team-only (`TEAM_TOOLS`) vs available to ordinary non-team sessions. */
  readonly teamScoped: boolean
  /** Provenance/taint behavior for B1 immediate & historical classification. */
  readonly peerContent: PeerContentClass
  /** Planned progressive rollout wave (#909 §2.2). */
  readonly wave: PilotWave
}

const REMOTE_CAPABLE: ReadonlySet<string> = new Set([
  'a2a_route', 'a2a_tasks', 'a2a_teams', 'a2a_status', 'a2a_probe', 'a2a_file_send', 'a2a_file_fetch', 'a2a_task_read',
])
const OUTBOUND_BODY_CARRIERS: ReadonlySet<string> = new Set(['a2a_ticket_read', 'superagent_read'])

function entry(
  legacyName: string,
  domain: string,
  action: string,
  wave: PilotWave,
  summary: string,
  teamScoped = TEAM_TOOLS.includes(legacyName),
): CanonicalActionEntry {
  const peerContent: PeerContentClass = OUTBOUND_BODY_CARRIERS.has(legacyName)
    ? 'outbound-body'
    : REMOTE_CAPABLE.has(legacyName)
      ? 'remote-capable'
      : 'local'
  return Object.freeze({ capabilityId: legacyName, domain, action, legacyName, summary, teamScoped, peerContent, wave })
}

/**
 * Closed 48-entry canonical manifest matching Appendix A of docs/design/909-a2a-tool-progressive-disclosure.md.
 * No dynamic reflection, no fuzzy/prefix/case-insensitive fallback.
 */
export const A2A_TOOL_MANIFEST: readonly CanonicalActionEntry[] = Object.freeze([
  // self (1)
  entry('a2a_whoami', 'self', 'whoami', 's3-core', 'Read this session identity, team binding, and approval status.'),
  // network (8)
  entry('a2a_teams', 'network', 'teams', 's3-core', 'List reachable A2A teams and advertised canvases.'),
  entry('a2a_status', 'network', 'status', 's3-core', 'Read host A2A network, peer link, and queue status.'),
  entry('a2a_tasks', 'network', 'tasks', 's3-core', 'List in-flight and recent A2A tasks in the task ledger.'),
  entry('a2a_probe', 'network', 'probe', 's3-core', 'Probe a peer or team reachability and live card state.'),
  entry('a2a_exposure', 'network', 'exposure', 's3-core', 'Inspect or adjust this session exposure rules.'),
  entry('a2a_report', 'network', 'report', 's3-core', 'Send an A2A progress or formal receipt for an owed task.'),
  entry('a2a_route', 'network', 'route', 's5-high-risk', 'Route a task message to another A2A team or peer.'),
  entry('a2a_task_read', 'network', 'task-read', 's3-core', 'Read details of a single A2A task ledger entry.'),
  // file (4)
  entry('a2a_file_send', 'file', 'send', 's5-high-risk', 'Stage and grant a file transfer over the A2A file channel.'),
  entry('a2a_file_fetch', 'file', 'fetch', 's3-core', 'Fetch a granted file by reference from the A2A file channel.'),
  entry('a2a_file_grants', 'file', 'grants', 's3-core', 'List active file-channel grants for this session.'),
  entry('a2a_file_revoke', 'file', 'revoke', 's3-core', 'Revoke a previously issued file-channel grant.'),
  // ticket (6) — S2 pilot
  entry('a2a_ticket_read', 'ticket', 'read', 's2-ticket', 'Read ticket details, history, notes, or outbound results allowed for your role.'),
  entry('a2a_ticket_report', 'ticket', 'report', 's2-ticket', 'Report ticket progress, question, blocked, failed, or ready outcome.'),
  entry('a2a_ticket_ack', 'ticket', 'ack', 's2-ticket', 'Acknowledge a follow-up trigger received on your ticket.'),
  entry('a2a_ticket_handback', 'ticket', 'handback', 's2-ticket', 'Hand a follow-up trigger back to the team router.'),
  entry('a2a_ticket_request', 'ticket', 'request', 's2-ticket', 'File a new request to the team on behalf of the active ticket.'),
  entry('a2a_ticket_note', 'ticket', 'note', 's2-ticket', 'Observer-only: leave a factual note on an open team ticket.'),
  // team (12)
  entry('superagent_split', 'team', 'split', 's4-team', 'Split an accepted ticket into child tickets when requested.'),
  entry('superagent_route', 'team', 'route', 's4-team', 'Accept, attach, or ignore a candidate trigger for the team.'),
  entry('superagent_read', 'team', 'read', 's4-team', 'Read team threads, tickets, and approved outbound results.'),
  entry('superagent_reply', 'team', 'reply', 's4-team', 'Send a router reply to a thread or requester.'),
  entry('superagent_note', 'team', 'note', 's4-team', 'Leave a router note on an open team ticket.'),
  entry('superagent_status', 'team', 'status', 's4-team', 'Inspect team status, queue, and member loads.'),
  entry('superagent_request', 'team', 'request', 's4-team', 'Submit a router-level request or follow-up.'),
  entry('superagent_assign', 'team', 'assign', 's4-team', 'Assign or redirect an open ticket to a team member.'),
  entry('superagent_rules_propose', 'team', 'rules-propose', 's4-team', 'Propose team policy or rule changes for owner review.'),
  entry('superagent_rules_apply', 'team', 'rules-apply', 's4-team', 'Apply an owner-approved team rule proposal.'),
  entry('superagent_decision_propose', 'team', 'decision-propose', 's4-team', 'Raise a team decision card for owner action.'),
  entry('a2a_team_message', 'team', 'peer-message', 's4-team', 'Send an authorized peer message inside the team channel.'),
  // member (2)
  entry('a2a_member_rules_propose', 'member', 'rules-propose', 's4-team', 'Propose a member-scoped rule change for owner approval.'),
  entry('a2a_member_rules_apply', 'member', 'rules-apply', 's4-team', 'Apply an approved member-scoped rule proposal.'),
  // decision (2)
  entry('a2a_decision_propose', 'decision', 'propose', 's5-high-risk', 'Observer: propose a decision card to the team owner.'),
  entry('a2a_decision_decide', 'decision', 'decide', 's5-high-risk', 'Designated approver: decide an authorized waiting card.'),
  // outbound (1)
  entry('a2a_outbound_request', 'outbound', 'request', 's5-high-risk', 'Submit a P0 outbound message request for owner approval.'),
  // tool (1)
  entry('a2a_tool_request', 'tool', 'request', 's4-team', 'Request an additional grantable tool for the team.'),
  // card (3)
  entry('a2a_card_cast', 'card', 'cast', 's4-team', 'Observer: cast a prepared card to a waiting session.'),
  entry('a2a_card_draft', 'card', 'draft', 's4-team', 'Observer: draft a card payload for owner review.'),
  entry('a2a_card_queue', 'card', 'queue', 's4-team', 'Observer: inspect or manage queued cards.'),
  // blueprint (3) — S1 pilot
  entry('superagent_blueprint_propose', 'blueprint', 'propose', 's1-blueprint', 'Builder: propose a staffing or topology blueprint batch for owner approval.'),
  entry('superagent_blueprint_apply', 'blueprint', 'apply', 's1-blueprint', 'Builder: apply your own blueprint after a fresh owner approval message.'),
  entry('superagent_blueprint_withdraw', 'blueprint', 'withdraw', 's1-blueprint', 'Builder: withdraw a pending blueprint proposal.'),
  // builder (5)
  entry('superagent_org_read', 'builder', 'inventory', 's3-core', 'Builder: inspect host teams, canvases, and member inventory.'),
  entry('superagent_rule_templates', 'builder', 'rule-templates', 's3-core', 'Builder: read available team rule templates.'),
  entry('superagent_net_doctor', 'builder', 'net-doctor', 's3-core', 'Builder: run read-only network diagnostics for team planning.', true),
  entry('superagent_issue_propose', 'builder', 'issue-propose', 's3-core', 'Builder: draft a repository issue proposal for owner review.'),
  entry('superagent_issue_file', 'builder', 'issue-file', 's3-core', 'Builder: file an owner-approved repository issue proposal.'),
])

const BY_DOMAIN_ACTION = new Map<string, CanonicalActionEntry>()
const BY_LEGACY = new Map<string, CanonicalActionEntry>()
const DOMAINS = new Set<string>()

for (const item of A2A_TOOL_MANIFEST) {
  const key = `${item.domain}/${item.action}`
  if (BY_DOMAIN_ACTION.has(key)) throw new Error(`duplicate canonical action in A2A_TOOL_MANIFEST: ${key}`)
  if (BY_LEGACY.has(item.legacyName)) throw new Error(`duplicate legacyName in A2A_TOOL_MANIFEST: ${item.legacyName}`)
  BY_DOMAIN_ACTION.set(key, item)
  BY_LEGACY.set(item.legacyName, item)
  DOMAINS.add(item.domain)
}

const POISON_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

/** Exact closed-map resolution from `(domain, action)`. Never uses prefix, case-folding, or fuzzy lookup. */
export function resolveCanonicalAction(domain: unknown, action: unknown): CanonicalActionEntry | undefined {
  if (typeof domain !== 'string' || typeof action !== 'string') return undefined
  if (domain === '' || action === '' || POISON_KEYS.has(domain) || POISON_KEYS.has(action)) return undefined
  if (domain.includes('/') || action.includes('/')) return undefined
  return BY_DOMAIN_ACTION.get(`${domain}/${action}`)
}

/** Exact 1:1 resolution from legacy tool name (remains stable as a tombstone even after legacy alias retirement). */
export function resolveLegacyCapability(legacyName: unknown): CanonicalActionEntry | undefined {
  if (typeof legacyName !== 'string' || legacyName === '' || POISON_KEYS.has(legacyName)) return undefined
  return BY_LEGACY.get(legacyName)
}

/** Exact closed check for whether `domain` exists in the manifest. */
export function isKnownDomain(domain: unknown): domain is string {
  return typeof domain === 'string' && !POISON_KEYS.has(domain) && DOMAINS.has(domain)
}

/**
 * Lossless canonical capability ID normalization for owner `blockedTools` / `blockedCapabilities` (#909 §2.3 B2).
 * Accepts either legacy tool names (`a2a_probe`) or canonical `domain/action` strings (`network/probe`),
 * preserves unknown non-A2A native tool names untouched, and never admits the blanket root `a2a` or `run_code`.
 */
export function normalizeBlockedCapabilities(entries: readonly string[]): readonly string[] {
  const out = new Set<string>()
  for (const raw of entries) {
    if (typeof raw !== 'string' || raw === '' || isRootGrantRefusedName(raw)) continue
    const slash = raw.indexOf('/')
    if (slash > 0) {
      const hit = resolveCanonicalAction(raw.slice(0, slash), raw.slice(slash + 1))
      if (hit !== undefined) out.add(hit.capabilityId)
      continue
    }
    const legacy = resolveLegacyCapability(raw)
    out.add(legacy !== undefined ? legacy.capabilityId : raw)
  }
  return [...out]
}

/**
 * Evaluate canonical capability authorization using existing `role-tools.ts` policy rules (#909 §2.3).
 * Never authorizes on the outer root name `a2a`; evaluates the resolved `canonical.capabilityId`.
 */
export function canonicalCapabilityRefusal(opts: {
  readonly role: Role | undefined
  readonly entry: CanonicalActionEntry
  readonly args?: unknown
  readonly granted?: readonly string[]
  readonly blocked?: readonly string[]
  readonly allowedMcpServers?: readonly string[]
  readonly authenticatedSession?: boolean
  /** #909 S3g: per-session peer-channel grant (`RoleTools.peerMessageOf`), never inherited by subagents. */
  readonly peerMessage?: boolean
  /** #909 S3g: false when a subagent calls under a parent session's authority (`executorSession !== authoritySession`). */
  readonly ownSession?: boolean
}): string | undefined {
  // Missing session identity must never masquerade as an ordinary unroled session (#909 §2.3).
  if (opts.authenticatedSession === false) {
    return '[a2a-dispatch] missing authenticated session identity'
  }
  // #909 S3g: mirror RoleTools.guard's per-session peer-channel gate identically across help and dispatch.
  if (opts.entry.capabilityId === 'a2a_team_message') {
    const ownSession = opts.ownSession !== false
    return ownSession && (opts.role === 'member' || opts.role === 'observer') && opts.peerMessage === true
      ? undefined
      : '[superagent] not-granted'
  }
  const normalizedBlocked = normalizeBlockedCapabilities(opts.blocked ?? [])
  if (opts.role === undefined) {
    // Ordinary non-team session: team-scoped capabilities are refused; non-team self/network/file keep original rules.
    if (opts.entry.teamScoped) {
      return `[a2a-dispatch] ${opts.entry.domain}/${opts.entry.action} requires a team role`
    }
    if (normalizedBlocked.includes(opts.entry.capabilityId)) {
      return `[a2a-dispatch] ${opts.entry.domain}/${opts.entry.action} is blocked`
    }
    return undefined
  }
  return roleToolRefusal(
    opts.role,
    opts.entry.capabilityId,
    opts.args,
    opts.granted ?? [],
    normalizedBlocked,
    opts.allowedMcpServers ?? [],
  )
}

/** Whether a canonical capability may be blocked by the owner for `role` (preserves report/ack/transport protection). */
export function isCanonicalBlockable(role: Role, capabilityId: string): boolean {
  if (isRootGrantRefusedName(capabilityId)) return false
  return blockableTool(role, capabilityId)
}
