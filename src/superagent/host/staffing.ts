/**
 * Staffing changes, the core (docs/design/superagent-staffing-changes.md W1/W2 as split by docs/design/superagent-builder.md
 * TB6 step 1, "S1a"): the host's executor of staffing operations, its ledger, the per-operation policy, and the confirmation
 * cards. The source is a field (`owner-local`, or `market:<handle>` once S1b adds that entry); nothing here is an agent tool.
 *
 * - **Executor.** The host carries out each operation with its own authority, through the same checks the canvas and team
 *   routes run (a joined session, its preset, one role per session, the canvas member checks). Nothing is skipped because
 *   the source is local. It runs the operations in order; on a failure it undoes the completed ones in reverse, and an undo
 *   that fails leaves the entry `partial` with each step's state (and a P1 card on each existing team it touched).
 * - **Ledger.** `staffing.json`, idempotent by change id: the same id with the same body answers what is recorded; with a
 *   different body it is refused (`conflict`). One parent entry, its ordered steps.
 * - **Policy.** `auto | confirm | off` per operation and source. `owner-local` never runs on `auto` (builder TB/point 3):
 *   it needs the owner's agreement (the builder's D10 gate, or the owner's control route), and a change to a team that
 *   exists also needs that team's confirmation card. `off` refuses the change.
 * - **This version (S1a).** `team.create`, `member.add` (with an optional profile), `team.rules.set` (with a scope) and,
 *   since the owner ruling of 2026-11-18, `member.retire` (a local member leaves the team's canvas; not the router, not a
 *   member working on a ticket), and since #800 (owner 2026-11-22) `team.github.set` (the team's GitHub Source: on/off, whose
 *   comments are a person's, which repositories and issues). `team.retire` and `member.retemplate` are refused as `not-yet`: a template needs #626 S2. Only existing sessions are used (S39); a template is refused.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/staffing
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { GITHUB_REPOS_MAX, REPO_RE, parseSettings, type TeamSettings } from './policy.ts'
import { CLI_HANDLE_RE } from '../../cli-deposit.ts'
import { normalizeOriginClaimByPeer } from '../../origin-claim-by-peer.ts'
import { parseSeatNames } from '../../owner-settings.ts'
import { formatRulesetHistoryNote, type BlueprintHistoryAttribution } from './blueprint-audit.ts'

/**
 * #808 P4 (owner 2026-11-23: "all the parameters" means the A2A ones): the team's A2A settings a blueprint may set with
 * team.settings.set: the A2A Source, progress receipts over A2A, the decision-card push, the reviewer's A2A address. The
 * team's other settings (intake, models, prompts, limits, pause, tools, MCP, prepare, repos) stay in the workbench GUI;
 * credentials and admission never come here.
 */
export const TEAM_SETTING_KEYS = ['sources', 'progressOff', 'decisionPush', 'reviewer'] as const

export const STAFFING_OPS = ['team.create', 'team.retire', 'member.add', 'member.retire', 'member.retemplate', 'team.rules.set', 'team.github.set', 'canvas.create', 'canvas.member.add', 'canvas.member.remove', 'canvas.requester.add', 'canvas.requester.remove', 'network.set', 'network.peer.add', 'network.peer.remove', 'network.originClaimByPeer.set', 'network.audience.add', 'network.audience.remove', 'team.approvers.set', 'session.join', 'session.seatName.set', 'session.title.set', 'team.settings.set'] as const
export type StaffingOp = typeof STAFFING_OPS[number]
export type StaffingSource = 'owner-local' | `market:${string}`
export type PolicyMode = 'auto' | 'confirm' | 'off'

/** What this version carries out; the rest is refused as `not-yet`. */
const BUILT: ReadonlySet<StaffingOp> = new Set(['team.create', 'member.add', 'member.retire', 'team.rules.set', 'team.github.set', 'canvas.create', 'canvas.member.add', 'canvas.member.remove', 'canvas.requester.add', 'canvas.requester.remove', 'network.set', 'network.peer.add', 'network.peer.remove', 'network.originClaimByPeer.set', 'network.audience.add', 'network.audience.remove', 'team.approvers.set', 'session.join', 'session.seatName.set', 'session.title.set', 'team.settings.set'])

/** #626 W2 defaults for the market; `owner-local` (a blueprint, agreed as a whole) is `confirm`, retiring is `off`. */
export const DEFAULT_POLICY: Readonly<Record<'owner-local' | 'market', Readonly<Record<StaffingOp, PolicyMode>>>> = {
  'owner-local': { 'team.create': 'confirm', 'team.retire': 'off', 'member.add': 'confirm', 'member.retire': 'confirm', 'member.retemplate': 'off', 'team.rules.set': 'confirm', 'team.github.set': 'confirm', 'canvas.create': 'confirm', 'canvas.member.add': 'confirm', 'canvas.member.remove': 'confirm', 'canvas.requester.add': 'confirm', 'canvas.requester.remove': 'confirm', 'network.set': 'confirm', 'network.peer.add': 'confirm', 'network.peer.remove': 'confirm', 'network.originClaimByPeer.set': 'confirm', 'network.audience.add': 'confirm', 'network.audience.remove': 'confirm', 'team.approvers.set': 'confirm', 'session.join': 'confirm', 'session.seatName.set': 'confirm', 'session.title.set': 'confirm', 'team.settings.set': 'confirm' },
  market: { 'team.create': 'confirm', 'team.retire': 'confirm', 'member.add': 'auto', 'member.retire': 'auto', 'member.retemplate': 'confirm', 'team.rules.set': 'confirm', 'team.github.set': 'confirm', 'canvas.create': 'off', 'canvas.member.add': 'off', 'canvas.member.remove': 'off', 'canvas.requester.add': 'off', 'canvas.requester.remove': 'off', 'network.set': 'off', 'network.peer.add': 'off', 'network.peer.remove': 'off', 'network.originClaimByPeer.set': 'off', 'network.audience.add': 'off', 'network.audience.remove': 'off', 'team.approvers.set': 'off', 'session.join': 'off', 'session.seatName.set': 'off', 'session.title.set': 'off', 'team.settings.set': 'off' },
}

/** The parameters each operation takes; any other key is refused (`not-allowed`, #626 W3: nothing outside these). */
const PARAMS: Readonly<Record<StaffingOp, readonly string[]>> = {
  'team.create': ['canvas', 'router'],
  'team.retire': ['team'],
  'member.add': ['team', 'session', 'profile'],
  'member.retire': ['team', 'seatId'],
  'member.retemplate': ['team', 'seatId', 'template'],
  'team.rules.set': ['team', 'scope', 'value'],
  'team.github.set': ['team', 'enabled', 'allowed', 'repos', 'intake'],
  'canvas.create': ['canvas'],
  'canvas.member.add': ['canvas', 'member', 'home'],
  'canvas.member.remove': ['canvas', 'member'],
  'canvas.requester.add': ['canvas', 'handle', 'home'],
  'canvas.requester.remove': ['canvas', 'handle'],
  'network.set': ['announce', 'teamScope', 'originClaimUrl', 'originClaimAudiences'],
  'network.peer.add': ['url'],
  'network.peer.remove': ['url'],
  'network.originClaimByPeer.set': ['peer', 'url'],
  'network.audience.add': ['url'],
  'network.audience.remove': ['url'],
  'team.approvers.set': ['team', 'approvers'],
  'session.join': ['session'],
  'session.seatName.set': ['session', 'name'],
  'session.title.set': ['session', 'title'],
  'team.settings.set': ['team', ...TEAM_SETTING_KEYS],
}

export interface StaffingOpInput { readonly op: StaffingOp; readonly params: Readonly<Record<string, unknown>> }
export interface StaffingChange {
  readonly id: string
  readonly source: StaffingSource
  /** Recorded, never trusted (#626 W1): who asked. */
  readonly by: { readonly session?: string; readonly person?: string; readonly name?: string; readonly role?: string }
  readonly summary?: string
  /** #838 E: the host this blueprint was written for (`<team>@<fp8>`); a host that is not it refuses the change (`wrong-host`). */
  readonly targetHost?: string
  readonly ops: readonly StaffingOpInput[]
}

export type StepState = 'pending' | 'done' | 'failed' | 'undone' | 'undo-failed' | 'skipped'
export type ChangeState = 'awaiting' | 'running' | 'done' | 'refused' | 'failed' | 'partial' | 'withdrawn'
export interface StaffingEntry {
  readonly id: string
  readonly source: StaffingSource
  readonly by: StaffingChange['by']
  readonly summary?: string
  readonly targetHost?: string
  readonly ops: readonly StaffingOpInput[]
  readonly hash: string
  readonly at: string
  state: ChangeState
  /** The owner's agreement (owner-local): when and how it was given. */
  agreed?: { readonly at: string; readonly via: string }
  /** One confirmation card per existing team the change touches: its card id and state; `via` when another approval stood in for it. */
  cards: Record<string, { card?: string; state: 'open' | 'confirmed' | 'refused'; via?: string }>
  steps: Array<{ op: StaffingOp; state: StepState; error?: string; result?: Record<string, string> }>
  /** BS2: each existing team's rule set this change touches, at its revision when it was recorded (`<team>|<scope>`). */
  bases?: Record<string, number>
  /** #856: exact approved superagent team owning each existing requester target canvas at submission time (`<canvas> -> <teamRef>`). */
  requesterTargets?: Record<string, string>
  reason?: string
  finished?: string
}

/** A team the executor works on: the parts of a superagent team host it needs. */
export interface StaffingTeam {
  readonly settings: { readonly canvas?: string; readonly router?: string; readonly members: readonly string[]; readonly approvers?: readonly string[]; readonly rules: ReadonlyArray<{ name: string; text: string; enabled: boolean }>; readonly dispatch: string; readonly profiles: Readonly<Record<string, unknown>>; readonly sources?: { readonly github?: boolean }; readonly allowed?: { readonly github?: readonly string[] }; readonly github?: { readonly repos: readonly string[]; readonly intake: 'mention' | 'all' } }
  saveSettings(raw: unknown, by: string): { ok: true } | { ok: false; error: string }
  /** The session a seat stands for now, or undefined. */
  memberOfSeat(seatId: string): string | undefined
  /** An open ticket a member owns now — running, parked, or named for it — or undefined (a member with one is not retired). */
  ticketOf?(session: string): string | undefined
  /** A confirmation card on this team for one change; its id. */
  proposeStaffingCard(changeId: string, question: string, reason: string, level: 'P0' | 'P1'): string | undefined
  /** Take an undecided confirmation card off the owner's desk. */
  withdrawStaffingCard?(cardId: string): void
  /** BS2: a rule set's revision (`team`, `dispatch`, `member:<session>`), and one line in its history. */
  ruleRevision?(scope: string): number
  recordRuleChange?(scope: string, change: { by: string; reason: string }): void
}

export interface StaffingDeps {
  readonly path: string
  /**
   * #903 P1: called once a blueprint has been withdrawn and that is saved, by whichever way it was withdrawn (its own
   * session, the owner's route, or an automatic withdrawal). The one place the card of a withdrawn blueprint is
   * taken off the owner's desk and voided in the ledger, so no entry point can leave an orphan card behind.
   */
  readonly onWithdrawn?: (id: string, reason?: string) => void
  /** #903 (3): a change reached refused, done, failed or partial, so a card still asking about it is stale. Called after that is saved. */
  readonly onEnded?: (id: string, state: ChangeState) => void
  /** #903 B7: optional delegate request thread + pass-review attribution for ruleset history lines. */
  readonly blueprintAttribution?: (entry: StaffingEntry) => BlueprintHistoryAttribution | undefined
  readonly now: () => string
  readonly logger: { info(format: string, ...args: unknown[]): void; warn(format: string, ...args: unknown[]): void }
  readonly team: (teamId: string) => StaffingTeam | undefined
  readonly teamOfCanvas: (canvas: string) => string | undefined
  /** The canvas route's create (its reserved-name check), and its remove. */
  readonly canvasCreate: (name: string) => { ok: true } | { ok: false; error: string }
  readonly canvasExists: (name: string) => boolean
  readonly canvasRemove: (name: string) => boolean
  /** The canvas route's add-member for a local session: joined, the member checks, the superagent team refusal. */
  readonly canvasAddLocal: (name: string, session: string) => Promise<{ ok: true } | { ok: false; error: string }>
  readonly canvasRemoveLocal: (name: string, session: string) => boolean
  /** The teams route's add: binds a canvas with its router as a team (preset and one-role checks); the team id. */
  readonly teamAdd: (canvas: string, router: string) => { ok: true; id: string } | { ok: false; error: string }
  /** Unbind a team the change created (its canvas and router cleared). */
  readonly teamUnbind: (teamId: string) => boolean
  /**
   * #808: a plain canvas's member write — the canvas route's own add-member checks (src/canvas-member-write.ts): a joined local
   * session, a zone-qualified remote session with its owner proof, or a CLI handle with its home pinned. Absent: canvas ops fail.
   */
  readonly canvasAddMember?: (name: string, member: string, home?: string) => Promise<{ ok: true; member: string } | { ok: false; error: string }>
  /** The canvas route's remove-member: a local session through its revoke, a remote ref unless suspended. */
  readonly canvasRemoveMember?: (name: string, member: string) => boolean
  /** The members a canvas has now. */
  readonly canvasMembers?: (name: string) => readonly string[]
  /**
   * #856: register or remove a remote CLI identity as an external requester on a superagent team's canvas (same home-pinning
   * and store gate as admitting a remote root; never a member, never touches bots or team rules). Optional `verifyTarget`
   * re-checks exact approved team ownership synchronously at the commit point after any async home-pinning. Absent: requester ops fail.
   */
  readonly canvasAddRequester?: (name: string, handle: string, home?: string, verifyTarget?: () => { ok: true } | { ok: false; error: string }) => Promise<{ ok: true; home: string } | { ok: false; error: string }>
  /** #838 E: this host's id as a blueprint's `targetHost` names it (`<team>@<fp8>`). Absent: a blueprint with a `targetHost` is refused. */
  readonly hostId?: () => string
  readonly canvasRemoveRequester?: (name: string, handle: string, verifyTarget?: () => { ok: true } | { ok: false; error: string }) => boolean
  readonly canvasRequesters?: (name: string) => readonly string[]
  /**
   * #808 P2: this host's a2a network settings as they will be after a restart (the running config, overlaid with what was
   * written to the home layer since boot). Absent: network ops fail.
   */
  readonly networkRead?: () => NetworkSettings
  /** #808 P2: merge these keys into the home layer's a2a config (src/owner-settings.ts writeHomeA2a). Takes effect on restart. */
  readonly networkWrite?: (changes: Partial<NetworkSettings>) => { ok: true } | { ok: false; error: string }
  /** #808 P3: a live local session joins the network (the join route's own steps); leave undoes it. */
  readonly sessionJoin?: (session: string) => { ok: true } | { ok: false; error: string }
  readonly sessionLeave?: (session: string) => boolean
  readonly sessionJoined?: (session: string) => boolean
  /** #808 P3: the owner's seat names (display labels only), and a whole-map write through the owner-settings writer. */
  readonly seatNamesRead?: () => Readonly<Record<string, string>>
  readonly seatNamesWrite?: (names: Record<string, string>) => { ok: true } | { ok: false; error: string }
  /** The session list's title (the host's session-title service): read a live local session's title, rename it (an explicit title, which the host pins), or put the automatic title back. */
  readonly sessionTitleRead?: (session: string) => { live: boolean; title?: string }
  /** Load a session that sleeps, so that its title can be set; it reads as live meanwhile. */
  readonly sessionTitleAwaken?: ((session: string) => Promise<void>) | undefined
  readonly sessionTitleRename?: (session: string, title: string) => { ok: true; title: string } | { ok: false; error: string }
  /** Back to the automatic title; true only when the host no longer keeps a user title (an empty session cannot unpin). */
  readonly sessionTitleReset?: (session: string) => boolean | Promise<boolean>
  /** Whether the host's session-title service is mounted now; checked at submit, not left to fail at apply. */
  readonly sessionTitleAvailable?: () => boolean
  /** A CLI member's pinned home origin (#809 R3: restored when a removal is undone). */
  readonly canvasCliHome?: (member: string) => string | undefined
  /** The owner's policy overrides, by source kind and op. */
  readonly policy?: () => Partial<Record<'owner-local' | 'market', Partial<Record<StaffingOp, PolicyMode>>>>
}

const LEDGER_CAP = 500
const CHANGE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/
const SOURCE = /^(owner-local|market:[a-z0-9-]{1,32}\/[0-9a-f]{16})$/
const NAME = /^[^\s/]{1,64}$/
const SESSION = /^session-[0-9a-f-]{8,64}$/
const SCOPE = /^(team|dispatch|member:seat-[0-9a-f]{8})$/
const RULE_TEXT_MAX = 4_000

type Refusal = { ok: false; code: 'not-allowed' | 'not-yet' | 'off' | 'conflict' | 'invalid' | 'unknown-team' | 'wrong-host'; error: string }

const sourceKind = (source: StaffingSource): 'owner-local' | 'market' => source === 'owner-local' ? 'owner-local' : 'market'
const hashOf = (change: StaffingChange): string => createHash('sha256').update(JSON.stringify({ source: change.source, by: change.by, summary: change.summary ?? '', ops: change.ops, ...(change.targetHost !== undefined ? { targetHost: change.targetHost } : {}) })).digest('hex')

/** A rule list as a rule set takes it: 1–40 rules of { name, text, enabled? }. */
function parseRuleList(value: unknown): Array<{ name: string; text: string; enabled: boolean }> | string {
  if (!Array.isArray(value) || value.length > 40) return 'a rule list is 0–40 rules of { name, text, enabled? }'
  const out: Array<{ name: string; text: string; enabled: boolean }> = []
  for (const rule of value) {
    const r = rule as { name?: unknown; text?: unknown; enabled?: unknown } | null
    if (r === null || typeof r !== 'object' || typeof r.name !== 'string' || !/^[a-z0-9-]{1,40}$/.test(r.name) || typeof r.text !== 'string' || r.text.trim() === '' || r.text.length > RULE_TEXT_MAX) return 'each rule is { name: a-z0-9-, text (1–4000 characters), enabled? }'
    if (out.some(o => o.name === r.name)) return `rule ${r.name} appears twice`
    out.push({ name: r.name, text: r.text, enabled: r.enabled !== false })
  }
  return out
}

/** A member profile in a blueprint (builder TB3): role, intake rules, repository. */
function parseProfile(value: unknown): { role?: string; rules?: Array<{ name: string; text: string; enabled: boolean }>; repo?: string } | string {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return 'profile is { role?, rules?, repo? }'
  const p = value as Record<string, unknown>
  if (Object.keys(p).some(key => !['role', 'rules', 'repo'].includes(key))) return 'profile takes only role, rules and repo'
  if (p.role !== undefined && (typeof p.role !== 'string' || p.role.length > 200)) return 'profile.role is text of at most 200 characters'
  if (p.repo !== undefined && (typeof p.repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(p.repo))) return 'profile.repo is owner/name'
  const rules = p.rules === undefined ? undefined : parseRuleList(p.rules)
  if (typeof rules === 'string') return `profile.rules: ${rules}`
  return { ...(typeof p.role === 'string' ? { role: p.role } : {}), ...(rules !== undefined ? { rules } : {}), ...(typeof p.repo === 'string' ? { repo: p.repo } : {}) }
}

/** A GitHub login whose comments count as a person's: a person, not a `[bot]` account (allowed lists people). */
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/

/**
 * `team.github.set` (#800): what the team's GitHub Source is — on or off, whose comments are a person's, which repositories'
 * issues reach it and which of them count. Each key is optional; at least one is given. The host's settings save checks it again.
 */
function githubSetRefusal(p: Readonly<Record<string, unknown>>): string | undefined {
  if (!['enabled', 'allowed', 'repos', 'intake'].some(key => key in p)) return 'team.github.set needs enabled, allowed, repos or intake'
  if ('enabled' in p && typeof p.enabled !== 'boolean') return 'enabled is true or false'
  if ('allowed' in p && (!Array.isArray(p.allowed) || p.allowed.length > 20 || p.allowed.some(x => typeof x !== 'string' || !GITHUB_LOGIN.test(x)))) return 'allowed lists at most 20 GitHub logins of people (no [bot] accounts)'
  if ('repos' in p && (!Array.isArray(p.repos) || p.repos.length > GITHUB_REPOS_MAX || p.repos.some(x => typeof x !== 'string' || !REPO_RE.test(x)))) return `repos lists at most ${String(GITHUB_REPOS_MAX)} repositories as owner/name`
  if ('intake' in p && p.intake !== 'mention' && p.intake !== 'all') return 'intake is mention or all'
  return undefined
}

/** #808 P2: the network keys a blueprint may set. Never credentials (apiKey, linkKeys) or the join allow-list. */
export interface NetworkSettings {
  readonly peers: readonly string[]
  readonly announce: boolean
  readonly teamScope: boolean
  readonly originClaimUrl: string
  readonly originClaimAudiences: readonly string[]
  readonly originClaimByPeer: Readonly<Record<string, string>>
}

/** An http(s) origin-like URL without credentials. */
/** The most operations one blueprint may carry (the network doctor's suggestion stays within it too). */
export const BLUEPRINT_OPS_MAX = 32

/** A URL a network op accepts: http(s), at most 200 characters, no user name or password. Shared with the network doctor's suggestion (#838). */
export function blueprintHttpUrl(value: unknown): value is string { return httpUrl(value) }

function httpUrl(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > 200) return false
  try { const u = new URL(value); return (u.protocol === 'http:' || u.protocol === 'https:') && u.username === '' && u.password === '' } catch { return false }
}

/** The blueprint ops that write this host's network settings (#808 P2, #838 E). */
export const isNetworkOp = (op: StaffingOp): boolean => op === 'network.set' || op === 'network.peer.add' || op === 'network.peer.remove' || op === 'network.originClaimByPeer.set' || op === 'network.audience.add' || op === 'network.audience.remove'

/** #838 H: keys the home-layer writer hot-loads (the next request sees them); `announce` starts a discovery announcer and waits for a restart. */
export const RESTART_ONLY_NETWORK_KEYS: readonly string[] = ['announce']
const AUDIENCE_MAX = 16

/** When the keys a network op wrote reach the running host: hot-loaded ones at once, `announce` after a restart. */
export function networkEffect(keys: readonly string[]): 'at once' | 'after a restart' | 'announce after a restart, the other keys at once' {
  const restart = keys.filter(k => RESTART_ONLY_NETWORK_KEYS.includes(k)).length
  return restart === 0 ? 'at once' : restart === keys.length ? 'after a restart' : 'announce after a restart, the other keys at once'
}

function networkOpRefusal(op: StaffingOp, p: Readonly<Record<string, unknown>>): string | undefined {
  if (op === 'network.set') {
    if (Object.keys(p).length === 0) return 'params: name at least one of announce, teamScope, originClaimUrl, originClaimAudiences'
    if ('announce' in p && typeof p.announce !== 'boolean') return 'announce is true or false'
    if ('teamScope' in p && typeof p.teamScope !== 'boolean') return 'teamScope is true or false'
    if ('originClaimUrl' in p && p.originClaimUrl !== '' && !httpUrl(p.originClaimUrl)) return 'originClaimUrl is an http(s) URL, or empty for the card URL'
    if ('originClaimAudiences' in p && (!Array.isArray(p.originClaimAudiences) || p.originClaimAudiences.length > AUDIENCE_MAX || !p.originClaimAudiences.every(httpUrl))) return 'originClaimAudiences is a list of up to 16 http(s) URLs'
    return undefined
  }
  if (op === 'network.peer.add' || op === 'network.peer.remove' || op === 'network.audience.add' || op === 'network.audience.remove') return httpUrl(p.url) ? undefined : 'url is the peer\'s http(s) URL'
  if (!httpUrl(p.peer)) return 'peer is a peer URL exactly as written in peers'
  if (p.url !== '' && !httpUrl(p.url)) return 'url is the http(s) claim URL for that peer, or empty to remove it'
  if (p.url !== '' && normalizeOriginClaimByPeer({ [p.peer as string]: p.url }).ignored.length > 0) return 'peer and url do not form a usable originClaimByPeer entry'
  return undefined
}

/** Apply one network op to settings (pure; the same rule in check() and step()). */
export function applyNetworkOp(op: StaffingOp, p: Readonly<Record<string, unknown>>, s: NetworkSettings): { ok: true; next: NetworkSettings; keys: Array<keyof NetworkSettings> } | { ok: false; error: string } {
  if (op === 'network.set') {
    const next = { ...s, ...p } as NetworkSettings
    return { ok: true, next, keys: Object.keys(p) as Array<keyof NetworkSettings> }
  }
  const url = p.url as string
  if (op === 'network.audience.add') {
    if (s.originClaimAudiences.includes(url)) return { ok: false, error: `originClaimAudiences has ${url} already` }
    if (s.originClaimAudiences.length >= AUDIENCE_MAX) return { ok: false, error: `originClaimAudiences already has ${String(AUDIENCE_MAX)} entries` }
    return { ok: true, next: { ...s, originClaimAudiences: [...s.originClaimAudiences, url] }, keys: ['originClaimAudiences'] }
  }
  if (op === 'network.audience.remove') {
    if (!s.originClaimAudiences.includes(url)) return { ok: false, error: `originClaimAudiences has no ${url}` }
    return { ok: true, next: { ...s, originClaimAudiences: s.originClaimAudiences.filter(x => x !== url) }, keys: ['originClaimAudiences'] }
  }
  if (op === 'network.peer.add') return s.peers.includes(url) ? { ok: false, error: `peers has ${url} already` } : { ok: true, next: { ...s, peers: [...s.peers, url] }, keys: ['peers'] }
  if (op === 'network.peer.remove') {
    if (!s.peers.includes(url)) return { ok: false, error: `peers has no ${url}` }
    if (Object.hasOwn(s.originClaimByPeer, url)) return { ok: false, error: `originClaimByPeer has an entry for ${url}: remove it first (network.originClaimByPeer.set with url "")` }
    return { ok: true, next: { ...s, peers: s.peers.filter(x => x !== url) }, keys: ['peers'] }
  }
  const peer = p.peer as string
  // An entry whose key is not written exactly as in peers is ignored at boot with only a log line: refuse it here.
  if (url !== '' && !s.peers.includes(peer)) return { ok: false, error: `${peer} is not in peers exactly as written: originClaimByPeer would ignore it` }
  if (url === '' && !Object.hasOwn(s.originClaimByPeer, peer)) return { ok: false, error: `originClaimByPeer has no entry for ${peer}` }
  const byPeer = { ...s.originClaimByPeer }
  if (url === '') delete byPeer[peer]; else byPeer[peer] = url
  // #817 R3: two keys naming the same peer with different claims are both dropped at boot: refuse the whole table here.
  if (url !== '' && normalizeOriginClaimByPeer(byPeer).ignored.length > 0) return { ok: false, error: `originClaimByPeer would then name ${peer} twice with different claim URLs (boot drops both)` }
  return { ok: true, next: { ...s, originClaimByPeer: byPeer }, keys: ['originClaimByPeer'] }
}

/** A member a plain canvas takes (#808): a local session id, a zone-qualified remote session, or a CLI handle such as superagent-team/<16 hex>. The host checks it again. */
const CANVAS_MEMBER = /^(session-[0-9a-f-]{8,64}|[A-Za-z0-9._-]{1,64}\/[A-Za-z0-9._@-]{1,96})$/

function canvasOpRefusal(op: StaffingOp, p: Readonly<Record<string, unknown>>): string | undefined {
  if (typeof p.canvas !== 'string' || !NAME.test(p.canvas)) return 'canvas is a canvas name'
  if (op === 'canvas.create') return undefined
  if (typeof p.member !== 'string' || !CANVAS_MEMBER.test(p.member)) return 'member is a local session id, a zone-qualified remote session, or a CLI handle'
  if ('home' in p && (op !== 'canvas.member.add' || typeof p.home !== 'string' || p.home.length > 200)) return 'home is the CLI member\'s home origin'
  return undefined
}

function canvasRequesterOpRefusal(op: StaffingOp, p: Readonly<Record<string, unknown>>): string | undefined {
  if (typeof p.canvas !== 'string' || !NAME.test(p.canvas)) return 'canvas is a canvas name'
  if (typeof p.handle !== 'string' || !CLI_HANDLE_RE.test(p.handle)) return 'handle is a remote CLI handle (<name>/<16 hex>)'
  if ('home' in p && (op !== 'canvas.requester.add' || !httpUrl(p.home))) return 'home is the requester\'s http(s) home origin without credentials'
  return undefined
}

export class StaffingExecutor {
  private entries: StaffingEntry[] = []

  constructor(private readonly d: StaffingDeps) {
    try { if (existsSync(d.path)) this.entries = (JSON.parse(readFileSync(d.path, 'utf8')) as { entries?: StaffingEntry[] }).entries ?? [] } catch { this.entries = [] }
    // A change that was running when the host stopped did not finish: record it so, never run it twice.
    for (const entry of this.entries) if (entry.state === 'running') { entry.state = 'partial'; entry.reason = 'the host stopped while it ran'; entry.finished = d.now() }
  }

  private save(): void {
    if (this.entries.length > LEDGER_CAP) this.entries = this.entries.slice(-LEDGER_CAP)
    mkdirSync(dirname(this.d.path), { recursive: true })
    const temporary = `${this.d.path}.tmp-${randomUUID()}`
    try { writeFileSync(temporary, JSON.stringify({ entries: this.entries }), { mode: 0o600, flag: 'wx' }); renameSync(temporary, this.d.path) } finally { rmSync(temporary, { force: true }) }
  }

  list(): readonly StaffingEntry[] { return this.entries }
  get(id: string): StaffingEntry | undefined { return this.entries.find(e => e.id === id) }

  private mode(source: StaffingSource, op: StaffingOp): PolicyMode {
    const kind = sourceKind(source)
    const set = this.d.policy?.()[kind]?.[op] ?? DEFAULT_POLICY[kind][op]
    // owner-local never runs on auto: a blueprint is agreed as a whole (builder point 3).
    return kind === 'owner-local' && set === 'auto' ? 'confirm' : set
  }

  /** Check a change's shape, policy and boundaries; the teams that exist which it touches. */
  private check(change: StaffingChange): { ok: true; existing: string[] } | Refusal {
    if (!CHANGE_ID.test(String(change.id))) return { ok: false, code: 'invalid', error: 'id is 1–80 of letters, digits and . _ : -' }
    if (!SOURCE.test(String(change.source))) return { ok: false, code: 'invalid', error: 'source is owner-local or market:<handle>' }
    if (!Array.isArray(change.ops) || change.ops.length === 0 || change.ops.length > BLUEPRINT_OPS_MAX) return { ok: false, code: 'invalid', error: `ops is 1–${String(BLUEPRINT_OPS_MAX)} operations` }
    const wrong = this.wrongHost(change.targetHost)
    if (wrong !== undefined) return wrong
    // #809 R1: teams and plain canvases this change creates are kept apart, so a canvas op never reaches a team's canvas
    // and a plain canvas is never taken for a team (teamRef).
    const created = new Set<string>()
    const createdCanvases = new Set<string>()
    const existing = new Set<string>()
    // #808 P2: network ops are simulated in order against the settings a restart would load.
    let net: NetworkSettings | undefined
    for (const [index, input] of change.ops.entries()) {
      const where = `ops[${String(index)}]`
      if (!(STAFFING_OPS as readonly string[]).includes(String(input?.op))) return { ok: false, code: 'invalid', error: `${where}.op is one of ${STAFFING_OPS.join(', ')}` }
      const params = input.params !== null && typeof input.params === 'object' && !Array.isArray(input.params) ? input.params : undefined
      if (params === undefined) return { ok: false, code: 'invalid', error: `${where}.params is an object` }
      const op = input.op as StaffingOp
      const extra = Object.keys(params).filter(key => !PARAMS[op].includes(key))
      if (extra.length > 0) return { ok: false, code: 'not-allowed', error: `${where} (${op}) takes no ${extra.join(', ')}: only ${PARAMS[op].join(', ')} (#626 W3)` }
      if (this.mode(change.source, input.op) === 'off') return { ok: false, code: 'off', error: `${input.op} is off for ${sourceKind(change.source)} changes` }
      // #856: external requester changes on a team canvas are strictly owner-local (never market, even under a policy override).
      if ((input.op === 'canvas.requester.add' || input.op === 'canvas.requester.remove') && change.source !== 'owner-local') return { ok: false, code: 'off', error: `${input.op} is off for ${sourceKind(change.source)} changes` }
      // Owner ruling 2026-11-18 gave retiring to the team builder (owner-local) only; the market's `auto` default for it stays unused.
      if (input.op === 'member.retire' && change.source !== 'owner-local') return { ok: false, code: 'not-yet', error: 'member.retire comes only from the team builder\'s blueprint (owner-local) in this version' }
      if (!BUILT.has(input.op)) return { ok: false, code: 'not-yet', error: `${input.op} is not carried out in this version (retiring a whole team is not in a blueprint; templates need #626 S2)` }
      const teamRef = (): string | Refusal => {
        const team = params.team
        if (typeof team !== 'string' || team === '') return { ok: false, code: 'invalid', error: `${where}.team is a team id, or a canvas this change creates` }
        if (created.has(team)) return team
        const id = this.d.team(team) !== undefined ? team : undefined
        if (id === undefined) return { ok: false, code: 'unknown-team', error: `${where}.team ${team}: no such team here (an existing team is named by its id; a new one by the canvas an earlier team.create makes)` }
        existing.add(id)
        return id
      }
      if (input.op === 'team.create') {
        if (typeof params.canvas !== 'string' || !NAME.test(params.canvas)) return { ok: false, code: 'invalid', error: `${where}.canvas is a canvas name` }
        if (typeof params.router !== 'string' || !SESSION.test(params.router)) return { ok: false, code: 'invalid', error: `${where}.router is an existing session (a template is not taken: S39)` }
        if (created.has(params.canvas) || createdCanvases.has(params.canvas) || this.d.canvasExists(params.canvas)) return { ok: false, code: 'invalid', error: `${where}: canvas ${params.canvas} exists already` }
        created.add(params.canvas)
      } else if (input.op === 'member.add') {
        const team = teamRef(); if (typeof team !== 'string') return team
        if (typeof params.session !== 'string' || !SESSION.test(params.session)) return { ok: false, code: 'invalid', error: `${where}.session is an existing session (a template is not taken: S39)` }
        if (params.profile !== undefined) { const profile = parseProfile(params.profile); if (typeof profile === 'string') return { ok: false, code: 'invalid', error: `${where}.${profile}` } }
      } else if (input.op === 'member.retire') {
        const team = teamRef(); if (typeof team !== 'string') return team
        if (created.has(team)) return { ok: false, code: 'invalid', error: `${where}: a team this change creates has no member to retire yet` }
        if (typeof params.seatId !== 'string' || params.seatId === '') return { ok: false, code: 'invalid', error: `${where}.seatId is the seat of a member on the team now` }
      } else if (input.op === 'canvas.create' || input.op === 'canvas.member.add' || input.op === 'canvas.member.remove') {
        const bad = canvasOpRefusal(input.op, params)
        if (bad !== undefined) return { ok: false, code: 'invalid', error: `${where}.${bad}` }
        const canvas = params.canvas as string
        // #808: a superagent team's canvas changes only through member.add / member.retire (the team's own checks and card).
        if (this.d.teamOfCanvas(canvas) !== undefined || created.has(canvas)) return { ok: false, code: 'invalid', error: `${where}: canvas ${canvas} is a superagent team's canvas: use member.add or member.retire` }
        if (input.op === 'canvas.create') {
          if (created.has(canvas) || createdCanvases.has(canvas) || this.d.canvasExists(canvas)) return { ok: false, code: 'invalid', error: `${where}: canvas ${canvas} exists already` }
          createdCanvases.add(canvas)
        } else if (!createdCanvases.has(canvas) && !this.d.canvasExists(canvas)) return { ok: false, code: 'invalid', error: `${where}: no canvas ${canvas}: create it first (canvas.create)` }
      } else if (input.op === 'canvas.requester.add' || input.op === 'canvas.requester.remove') {
        const bad = canvasRequesterOpRefusal(input.op, params)
        if (bad !== undefined) return { ok: false, code: 'invalid', error: `${where}.${bad}` }
        if (this.d.canvasAddRequester === undefined || this.d.canvasRemoveRequester === undefined) return { ok: false, code: 'not-yet', error: `${where}: this host does not carry canvas requester writes` }
        const canvas = params.canvas as string
        // #856: only a superagent team's canvas (existing or created by an earlier team.create in this change);
        // plain canvases use canvas.member.add/remove. Owner agrees directly in the builder session (D10), so no team card is added.
        if (this.d.teamOfCanvas(canvas) === undefined && !created.has(canvas)) return { ok: false, code: 'invalid', error: `${where}: canvas ${canvas} is not a superagent team's canvas (for a plain canvas use canvas.member.add or canvas.member.remove)` }
      } else if (isNetworkOp(input.op)) {
        const bad = networkOpRefusal(input.op, params)
        if (bad !== undefined) return { ok: false, code: 'invalid', error: `${where}.${bad}` }
        if (this.d.networkRead === undefined || this.d.networkWrite === undefined) return { ok: false, code: 'not-yet', error: `${where}: this host does not carry network settings writes` }
        net ??= this.d.networkRead()
        const applied = applyNetworkOp(input.op, params, net)
        if (!applied.ok) return { ok: false, code: 'invalid', error: `${where}: ${applied.error}` }
        net = applied.next
      } else if (input.op === 'team.settings.set') {
        const team = teamRef(); if (typeof team !== 'string') return team
        const raw = Object.fromEntries(Object.entries(params).filter(([k]) => k !== 'team'))
        if (Object.keys(raw).length === 0) return { ok: false, code: 'invalid', error: `${where}: name at least one of ${TEAM_SETTING_KEYS.join(', ')}` }
        if ('sources' in raw && (raw.sources === null || typeof raw.sources !== 'object' || Array.isArray(raw.sources) || Object.keys(raw.sources as object).some(k => k !== 'a2a'))) return { ok: false, code: 'invalid', error: `${where}.sources sets only a2a (the GitHub Source is team.github.set; the workbench Source stays in the GUI)` }
        // The team's own checks, as a dry run, when the team is here now.
        const now = this.d.team(team)?.settings as TeamSettings | undefined
        if (now !== undefined) { const dry = parseSettings(raw, now); if (!dry.ok) return { ok: false, code: 'invalid', error: `${where}: ${dry.error}` } }
      } else if (input.op === 'team.approvers.set') {
        const team = teamRef(); if (typeof team !== 'string') return team
        if (!Array.isArray(params.approvers) || params.approvers.length > 10 || !params.approvers.every((x: unknown) => typeof x === 'string' && SESSION.test(x))) return { ok: false, code: 'invalid', error: `${where}.approvers is a list of at most 10 session ids ([] clears it)` }
      } else if (input.op === 'session.join') {
        if (typeof params.session !== 'string' || !SESSION.test(params.session)) return { ok: false, code: 'invalid', error: `${where}.session is a local session id` }
        if (this.d.sessionJoin === undefined) return { ok: false, code: 'not-yet', error: `${where}: this host does not carry session joins` }
      } else if (input.op === 'session.seatName.set') {
        if (typeof params.session !== 'string' || !SESSION.test(params.session)) return { ok: false, code: 'invalid', error: `${where}.session is a local session id` }
        if (typeof params.name !== 'string' || (params.name !== '' && parseSeatNames({ [params.session]: params.name }) === undefined)) return { ok: false, code: 'invalid', error: `${where}.name is a display label of at most 64 characters, not shaped like an address ('' clears it)` }
        if (this.d.seatNamesRead === undefined || this.d.seatNamesWrite === undefined) return { ok: false, code: 'not-yet', error: `${where}: this host does not carry seat names` }
      } else if (input.op === 'session.title.set') {
        if (typeof params.session !== 'string' || !SESSION.test(params.session)) return { ok: false, code: 'invalid', error: `${where}.session is a local session id` }
        if (typeof params.title !== 'string' || params.title.trim() === '' || parseSeatNames({ [params.session]: params.title }) === undefined) return { ok: false, code: 'invalid', error: `${where}.title is a title of at most 64 characters, not shaped like an address` }
        // The session list collapses runs of spaces (the host's normalizeSessionTitle): what the owner previews is what shows.
        const shown = params.title.replace(/\s+/gu, ' ').trim()
        if (shown !== params.title.trim()) return { ok: false, code: 'invalid', error: `${where}.title would be shown as «${shown}»: the session list collapses runs of spaces; give it that way` }
        if (this.d.sessionTitleRead === undefined || this.d.sessionTitleRename === undefined || this.d.sessionTitleReset === undefined) return { ok: false, code: 'not-yet', error: `${where}: this host does not carry session titles` }
        if (this.d.sessionTitleAvailable?.() === false) return { ok: false, code: 'not-yet', error: `${where}: this host's session-title service is not mounted now` }
        if (!this.d.sessionTitleRead(params.session).live) return { ok: false, code: 'invalid', error: `${where}.session is not a live local session` }
      } else if (input.op === 'team.github.set') {
        const team = teamRef(); if (typeof team !== 'string') return team
        const bad = githubSetRefusal(params)
        if (bad !== undefined) return { ok: false, code: 'invalid', error: `${where}.${bad}` }
      } else if (input.op === 'team.rules.set') {
        const team = teamRef(); if (typeof team !== 'string') return team
        if (typeof params.scope !== 'string' || !SCOPE.test(params.scope)) return { ok: false, code: 'invalid', error: `${where}.scope is team, dispatch or member:<seatId>` }
        if (params.scope === 'dispatch') { if (typeof params.value !== 'string' || params.value.length > RULE_TEXT_MAX) return { ok: false, code: 'invalid', error: `${where}.value is the dispatch text (at most 4000 characters)` } }
        else { const rules = parseRuleList(params.value); if (typeof rules === 'string') return { ok: false, code: 'invalid', error: `${where}.value: ${rules}` } }
        if (params.scope.startsWith('member:') && created.has(team)) return { ok: false, code: 'invalid', error: `${where}: a member of a new team gets its rules in member.add's profile` }
      }
    }
    return { ok: true, existing: [...existing] }
  }

  /**
   * Record a change. Same id and body: the recorded entry. A change whose ops are all `auto` runs at once; otherwise it waits
   * for the owner's agreement (`owner-local`) and one confirmation card per existing team it touches.
   */
  async submit(change: StaffingChange): Promise<{ ok: true; entry: StaffingEntry; duplicate?: true } | Refusal> {
    const hash = hashOf(change)
    const known = this.get(change.id)
    if (known !== undefined) return known.hash === hash ? { ok: true, entry: known, duplicate: true } : { ok: false, code: 'conflict', error: `change ${change.id} was recorded with a different body` }
    const checked = this.check(change)
    if (!checked.ok) return checked
    const allAuto = change.ops.every(input => this.mode(change.source, input.op) === 'auto')
    const entry: StaffingEntry = { id: change.id, source: change.source, by: change.by, ...(change.summary !== undefined ? { summary: change.summary.slice(0, 500) } : {}), ...(change.targetHost !== undefined ? { targetHost: change.targetHost } : {}), ops: change.ops, hash, at: this.d.now(), state: 'awaiting', cards: {}, steps: change.ops.map(input => ({ op: input.op, state: 'pending' as const })) }
    // BS2: the revisions the change was drafted against; it is refused at run time if one moved (read again, propose afresh).
    const bases: Record<string, number> = {}
    for (const input of change.ops) {
      if (input.op !== 'team.rules.set' || !checked.existing.includes(input.params.team as string)) continue
      const team = this.d.team(input.params.team as string)
      const scope = this.scopeKey(team, input.params.scope as string)
      if (team?.ruleRevision !== undefined && scope !== undefined) bases[`${input.params.team as string}|${scope}`] = team.ruleRevision(scope)
    }
    if (Object.keys(bases).length > 0) entry.bases = bases
    // #856: pin the exact superagent team owning each existing requester canvas at submission/approval time.
    const requesterTargets: Record<string, string> = {}
    const createdInDraft = new Set<string>()
    for (const input of change.ops) {
      if (input.op === 'team.create' && typeof input.params.canvas === 'string') createdInDraft.add(input.params.canvas)
      if ((input.op === 'canvas.requester.add' || input.op === 'canvas.requester.remove') && typeof input.params.canvas === 'string' && !createdInDraft.has(input.params.canvas)) {
        const ownerTeam = this.d.teamOfCanvas(input.params.canvas)
        if (ownerTeam !== undefined) requesterTargets[input.params.canvas] = ownerTeam
      }
    }
    if (Object.keys(requesterTargets).length > 0) entry.requesterTargets = requesterTargets
    this.entries.push(entry)
    if (!allAuto) {
      for (const teamId of checked.existing) {
        const ops = change.ops.filter(input => input.params.team === teamId)
        const card = this.d.team(teamId)?.proposeStaffingCard(change.id, `编制变更 ${change.id}：${ops.length} 项改动到本团队（${ops.map(o => o.op).join('、')}），来源 ${change.source}${change.by.name !== undefined ? `（${change.by.name}）` : ''}`, `${change.summary ?? ''}\n${ops.map(o => `- ${o.op} ${JSON.stringify(o.params).slice(0, 400)}`).join('\n')}`.trim(), 'P1')
        entry.cards[teamId] = { ...(card !== undefined ? { card } : {}), state: 'open' }
      }
    }
    this.save()
    this.d.logger.info('superagent: staffing change %s recorded (%s, %d ops)', change.id, change.source, change.ops.length)
    if (allAuto || this.ready(entry)) await this.run(entry)
    return { ok: true, entry }
  }

  /**
   * The owner agreed to an `owner-local` change (the builder's D10 gate, or the owner's control route). `covers` names teams
   * whose confirmation this same approval gives (#903 (3): the P0 blueprint card, which only the browser owner decides and
   * which lists them); their open cards are taken back. No other caller passes it.
   */
  async agree(id: string, via: string, options: { readonly covers?: readonly string[] } = {}): Promise<{ ok: true; entry: StaffingEntry } | { ok: false; code: string; error: string }> {
    const entry = this.get(id)
    if (entry === undefined) return { ok: false, code: 'unknown', error: `no staffing change ${id}` }
    if (entry.state !== 'awaiting') return { ok: false, code: 'not-awaiting', error: `change ${id} is ${entry.state}` }
    const wrong = this.wrongHost(entry.targetHost)
    if (wrong !== undefined) {
      entry.state = 'refused'; entry.reason = wrong.error; entry.finished = this.d.now(); this.save()
      this.takeBackCards(entry)
      this.d.onEnded?.(id, entry.state)
      return { ok: false, code: wrong.code, error: wrong.error }
    }
    entry.agreed = { at: this.d.now(), via }
    const covered: Array<[string, string | undefined]> = []
    for (const teamId of options.covers ?? []) {
      const card = entry.cards[teamId]
      if (card?.state !== 'open') continue
      card.state = 'confirmed'; card.via = via
      covered.push([teamId, card.card])
    }
    this.save()
    for (const [teamId, card] of covered) if (card !== undefined) this.d.team(teamId)?.withdrawStaffingCard?.(card)
    if (this.ready(entry)) await this.run(entry)
    return { ok: true, entry }
  }

  /** A team's confirmation card was decided. */
  async cardDecided(id: string, teamId: string, confirmed: boolean): Promise<void> {
    const entry = this.get(id)
    const card = entry?.cards[teamId]
    if (entry === undefined || card === undefined || entry.state !== 'awaiting' || card.state !== 'open') return
    card.state = confirmed ? 'confirmed' : 'refused'
    if (!confirmed) { entry.state = 'refused'; entry.reason = `team ${teamId} refused it on its card`; entry.finished = this.d.now() }
    this.save()
    if (!confirmed) { this.takeBackCards(entry); this.d.onEnded?.(id, entry.state) }
    if (confirmed && this.ready(entry)) await this.run(entry)
  }

  /** The other teams' cards of a change that is over: nothing is left to confirm. */
  private takeBackCards(entry: StaffingEntry): void {
    for (const [teamId, card] of Object.entries(entry.cards)) if (card.state === 'open' && card.card !== undefined) this.d.team(teamId)?.withdrawStaffingCard?.(card.card)
  }

  private ready(entry: StaffingEntry): boolean {
    if (entry.state !== 'awaiting') return false
    // Every existing team it touches has confirmed on its card.
    if (Object.values(entry.cards).some(card => card.state !== 'confirmed')) return false
    // owner-local: the owner agreed (a blueprint is agreed as a whole). The market's entry (S1b) decides its own gate; here a
    // market change runs only when all its ops are auto or its teams' cards stand for the confirmation.
    if (sourceKind(entry.source) === 'owner-local') return entry.agreed !== undefined
    return entry.ops.every(input => this.mode(entry.source, input.op) === 'auto') || Object.keys(entry.cards).length > 0
  }

  /** The rule-changes scope a staffing scope stands for on a team (`member:<seatId>` → `member:<session>`). */
  private scopeKey(team: StaffingTeam | undefined, scope: string): string | undefined {
    if (scope === 'team' || scope === 'dispatch') return scope
    const member = team?.memberOfSeat(scope.slice('member:'.length))
    return member === undefined ? undefined : `member:${member}`
  }

  /** Withdraw a change still awaiting, by whoever recorded it (`by.session`). */
  withdraw(id: string, session: string): { ok: true } | { ok: false; code: string; error: string } {
    const entry = this.get(id)
    if (entry === undefined) return { ok: false, code: 'unknown', error: `no staffing change ${id}` }
    if (entry.by.session !== session) return { ok: false, code: 'not-yours', error: `change ${id} was not drafted in this session` }
    if (entry.state !== 'awaiting') return { ok: false, code: 'not-awaiting', error: `change ${id} is ${entry.state}` }
    entry.state = 'withdrawn'
    entry.finished = this.d.now()
    this.save()
    this.takeBackCards(entry)
    this.d.onWithdrawn?.(id)
    return { ok: true }
  }

  /** Withdraw an awaiting change from the owner/delegate builder control route (#903 S3). */
  withdrawByOwner(id: string, reason?: string): { ok: true; entry: StaffingEntry } | { ok: false; code: string; error: string } {
    const entry = this.get(id)
    if (entry === undefined) return { ok: false, code: 'unknown', error: `no staffing change ${id}` }
    if (entry.state !== 'awaiting') return { ok: false, code: 'not-awaiting', error: `change ${id} is ${entry.state}` }
    entry.state = 'withdrawn'
    if (reason !== undefined && reason.trim() !== '') entry.reason = reason.trim().slice(0, 500)
    entry.finished = this.d.now()
    this.save()
    this.takeBackCards(entry)
    this.d.onWithdrawn?.(id, reason)
    return { ok: true, entry }
  }

  /** Carry the change out in order; on a failure, undo the completed steps in reverse. */
  /** #838 E: a blueprint written for another host never runs here, however it came to be agreed. */
  private wrongHost(targetHost: string | undefined): Refusal | undefined {
    if (targetHost === undefined) return undefined
    if (typeof targetHost !== 'string' || targetHost === '' || targetHost.length > 120) return { ok: false, code: 'invalid', error: 'targetHost is the host id <team>@<fingerprint>' }
    const own = this.d.hostId?.()
    if (own === undefined) return { ok: false, code: 'not-yet', error: 'this host cannot tell its own id, so it cannot check the blueprint\'s targetHost' }
    return own === targetHost ? undefined : { ok: false, code: 'wrong-host', error: `this blueprint is for host ${targetHost}, this host is ${own}: it is not run here` }
  }

  private async run(entry: StaffingEntry): Promise<void> {
    await this.execute(entry)
    this.d.onEnded?.(entry.id, entry.state)
  }

  private async execute(entry: StaffingEntry): Promise<void> {
    const wrong = this.wrongHost(entry.targetHost)
    if (wrong !== undefined) {
      entry.state = 'failed'; entry.reason = wrong.error; entry.finished = this.d.now()
      for (const step of entry.steps) step.state = 'skipped'
      this.save()
      return
    }
    // A rule set that moved since the change was drafted: nothing runs (BS2, as superagent_rules_apply's stale check).
    for (const [key, base] of Object.entries(entry.bases ?? {})) {
      const [teamId, scope] = key.split('|') as [string, string]
      const now = this.d.team(teamId)?.ruleRevision?.(scope)
      if (now !== undefined && now !== base) {
        entry.state = 'failed'
        entry.reason = `team ${teamId}'s ${scope} rules changed after the change was drafted (revision ${String(base)} → ${String(now)}): read again and propose afresh`
        entry.finished = this.d.now()
        for (const step of entry.steps) step.state = 'skipped'
        this.save()
        return
      }
    }
    entry.state = 'running'
    this.save()
    const created = new Map<string, string>()
    const undo: Array<{ index: number; fn: () => boolean | Promise<boolean> }> = []
    const resolve = (team: unknown): string | undefined => typeof team === 'string' ? created.get(team) ?? team : undefined
    for (const [index, input] of entry.ops.entries()) {
      const step = entry.steps[index]!
      try {
        const out = await this.step(input, resolve, created, fn => undo.push({ index, fn }), entry)
        if (!out.ok) throw new Error(out.error)
        step.state = 'done'
        if (out.result !== undefined) step.result = out.result
      } catch (error) {
        step.state = 'failed'
        step.error = String(error instanceof Error ? error.message : error).slice(0, 300)
        for (const later of entry.steps.slice(index + 1)) later.state = 'skipped'
        let clean = true
        for (const { index: done, fn } of undo.reverse()) {
          let ok = false
          let undoError: string | undefined
          try { ok = await fn() } catch (err) { ok = false; undoError = String(err instanceof Error ? err.message : err).slice(0, 300) }
          entry.steps[done]!.state = ok ? 'undone' : 'undo-failed'
          if (!ok && undoError !== undefined) entry.steps[done]!.error = undoError
          clean &&= ok
        }
        entry.state = clean ? 'failed' : 'partial'
        entry.reason = `${input.op} failed: ${step.error}`
        entry.finished = this.d.now()
        this.save()
        this.d.logger.warn('superagent: staffing change %s %s at step %d: %s', entry.id, entry.state, index, step.error)
        if (!clean) for (const teamId of Object.keys(entry.cards)) this.d.team(teamId)?.proposeStaffingCard(entry.id, `编制变更 ${entry.id} 只做了一部分（撤销没有全部成功）`, entry.steps.map((s, i) => `${String(i + 1)}. ${s.op}: ${s.state}${s.error !== undefined ? `（${s.error}）` : ''}`).join('\n'), 'P1')
        return
      }
    }
    entry.state = 'done'
    entry.finished = this.d.now()
    this.save()
    this.d.logger.info('superagent: staffing change %s done', entry.id)
  }

  private async step(input: StaffingOpInput, resolve: (team: unknown) => string | undefined, created: Map<string, string>, onUndo: (fn: () => boolean | Promise<boolean>) => void, entry: StaffingEntry): Promise<{ ok: true; result?: Record<string, string> } | { ok: false; error: string }> {
    const p = input.params
    const by = 'staffing'
    // TB4 / #903 B7: each rule set the change writes gets one line in its history (with request + pass-review attribution when present); an undo gets one too.
    const { drafted, note } = formatRulesetHistoryNote(entry, entry.agreed?.at ?? this.d.now(), this.d.blueprintAttribution?.(entry))
    const history = (team: StaffingTeam, scope: string, reason: string): void => { try { team.recordRuleChange?.(scope, { by: entry.by.session !== undefined ? 'builder' : 'staffing', reason }) } catch { /* the history is a record, not the change */ } }
    if (input.op === 'team.create') {
      const canvas = p.canvas as string, router = p.router as string
      const made = this.d.canvasCreate(canvas)
      if (!made.ok) return made
      onUndo(() => this.d.canvasRemove(canvas))
      const joined = await this.d.canvasAddLocal(canvas, router)
      if (!joined.ok) return joined
      onUndo(() => this.d.canvasRemoveLocal(canvas, router))
      const bound = this.d.teamAdd(canvas, router)
      if (!bound.ok) return bound
      onUndo(() => this.d.teamUnbind(bound.id))
      created.set(canvas, bound.id)
      return { ok: true, result: { teamId: bound.id, canvas } }
    }
    // #808: plain canvas ops. The owner's agreement in the builder session is the operator's own act (owner ruling
    // 2026-11-22); the member it writes is the explicit canvas record admission reads, traced to this entry in the ledger.
    // #808 P3: a local session joins the network; seat names (display labels only, never routing or admission).
    if (input.op === 'session.join') {
      const session = p.session as string
      if (this.d.sessionJoined?.(session) === true) return { ok: true, result: { session, joined: 'already', by: `builder-blueprint ${entry.id}` } }
      const joined = this.d.sessionJoin!(session)
      if (!joined.ok) return joined
      onUndo(() => this.d.sessionLeave?.(session) ?? false)
      return { ok: true, result: { session, joined: 'now', by: `builder-blueprint ${entry.id}` } }
    }
    if (input.op === 'session.seatName.set') {
      const session = p.session as string, name = p.name as string
      const before = { ...this.d.seatNamesRead!() }
      const next = { ...before }
      if (name === '') delete next[session]; else next[session] = name.trim()
      const wrote = this.d.seatNamesWrite!(next)
      if (!wrote.ok) return wrote
      onUndo(() => this.d.seatNamesWrite!(before).ok)
      return { ok: true, result: { session, seatName: name === '' ? 'cleared' : 'set', by: `builder-blueprint ${entry.id}` } }
    }
    if (input.op === 'session.title.set') {
      const session = p.session as string, title = (p.title as string).trim()
      await this.d.sessionTitleAwaken?.(session)
      const before = this.d.sessionTitleRead!(session)
      if (!before.live) return { ok: false, error: `no live local session ${session}` }
      const renamed = this.d.sessionTitleRename!(session, title)
      if (!renamed.ok) return renamed
      // Undo puts the exact earlier text back (pinned, as any explicit title is); with none before, the automatic title comes back.
      const earlier = before.title
      const putBack = async (): Promise<boolean> => { if (earlier === undefined) return await this.d.sessionTitleReset!(session); const back = this.d.sessionTitleRename!(session, earlier); return back.ok && back.title === earlier }
      // The host may store less than was previewed (its byte limit is its own): then this step did not do what was agreed.
      if (renamed.title !== title) {
        const restored = await putBack()
        return { ok: false, error: `the host stored the title as «${renamed.title}», not as previewed (its length limit); ${restored ? 'the earlier title is back' : 'putting the earlier title back failed'}` }
      }
      onUndo(putBack)
      return { ok: true, result: { session, title: renamed.title, by: `builder-blueprint ${entry.id}` } }
    }
    // #808 P2: network settings, merged key by key into the home layer's a2a config; they take effect on restart.
    if (isNetworkOp(input.op)) {
      if (this.d.networkRead === undefined || this.d.networkWrite === undefined) return { ok: false, error: 'this host does not carry network settings writes' }
      const before = this.d.networkRead()
      const applied = applyNetworkOp(input.op, p, before)
      if (!applied.ok) return applied
      const changes = Object.fromEntries(applied.keys.map(k => [k, applied.next[k]])) as Partial<NetworkSettings>
      const wrote = this.d.networkWrite(changes)
      if (!wrote.ok) return wrote
      const previous = Object.fromEntries(applied.keys.map(k => [k, before[k]])) as Partial<NetworkSettings>
      onUndo(() => this.d.networkWrite!(previous).ok)
      return { ok: true, result: { keys: applied.keys.join(','), takesEffect: networkEffect(applied.keys), by: `builder-blueprint ${entry.id}` } }
    }
    // #809 R1: checked again at run time: a canvas bound to a superagent team since submit (or by an earlier step) is refused.
    if ((input.op === 'canvas.create' || input.op === 'canvas.member.add' || input.op === 'canvas.member.remove') && (this.d.teamOfCanvas(p.canvas as string) !== undefined || created.has(p.canvas as string))) {
      return { ok: false, error: `canvas ${String(p.canvas)} is a superagent team's canvas: use member.add or member.retire` }
    }
    if (input.op === 'canvas.create') {
      const canvas = p.canvas as string
      const made = this.d.canvasCreate(canvas)
      if (!made.ok) return made
      onUndo(() => this.d.canvasRemove(canvas))
      return { ok: true, result: { canvas, by: `builder-blueprint ${entry.id}` } }
    }
    if (input.op === 'canvas.member.add' || input.op === 'canvas.member.remove') {
      const canvas = p.canvas as string, member = p.member as string
      if (this.d.canvasAddMember === undefined || this.d.canvasRemoveMember === undefined) return { ok: false, error: 'this host does not carry canvas member writes' }
      // #809 R2: the members before the write; the host may store a normalized ref (an owner-qualified remote member), so
      // "was it there" is decided on the ref the host wrote, never on the input.
      const before = new Set(this.d.canvasMembers?.(canvas) ?? [])
      if (input.op === 'canvas.member.add') {
        const added = await this.d.canvasAddMember(canvas, member, typeof p.home === 'string' ? p.home : undefined)
        if (!added.ok) return added
        if (!before.has(added.member)) onUndo(() => this.d.canvasRemoveMember!(canvas, added.member))
        return { ok: true, result: { canvas, member: added.member, by: `builder-blueprint ${entry.id}` } }
      }
      if (!before.has(member)) return { ok: false, error: `${member} is not on canvas ${canvas}` }
      // #809 R3: removing a CLI member from its last canvas forgets its pinned home; an undo puts the same home back.
      const home = this.d.canvasCliHome?.(member)
      if (!this.d.canvasRemoveMember(canvas, member)) return { ok: false, error: `${member} could not be taken off canvas ${canvas}` }
      onUndo(async () => (await this.d.canvasAddMember!(canvas, member, home)).ok)
      return { ok: true, result: { canvas, member, by: `builder-blueprint ${entry.id}` } }
    }
    if (input.op === 'canvas.requester.add' || input.op === 'canvas.requester.remove') {
      const canvas = p.canvas as string, handle = p.handle as string
      // #856: pin the exact approved superagent team owning this canvas (from submit time or an earlier team.create in this change)
      // and re-verify it synchronously right before every write (including after async home-pinning and during undo recovery).
      const approvedTeam = created.get(canvas) ?? entry.requesterTargets?.[canvas]
      const verifyTarget = (): { ok: true } | { ok: false; error: string } => {
        if (typeof approvedTeam !== 'string') return { ok: false, error: `canvas ${canvas} has no recorded approved team: propose afresh` }
        if (!this.d.canvasExists(canvas)) {
          return { ok: false, error: `canvas ${canvas} no longer exists` }
        }
        const liveTeam = this.d.teamOfCanvas(canvas)
        if (liveTeam === undefined) {
          return { ok: false, error: `canvas ${canvas} is not a superagent team's canvas` }
        }
        if (approvedTeam !== undefined && liveTeam !== approvedTeam) {
          return { ok: false, error: `canvas ${canvas} ownership changed from approved team ${approvedTeam} to ${liveTeam}` }
        }
        return { ok: true }
      }
      const targetCheck = verifyTarget()
      if (!targetCheck.ok) return targetCheck
      if (this.d.canvasAddRequester === undefined || this.d.canvasRemoveRequester === undefined) {
        return { ok: false, error: 'this host does not carry canvas requester writes' }
      }
      const before = new Set(this.d.canvasRequesters?.(canvas) ?? [])
      if (input.op === 'canvas.requester.add') {
        const added = await this.d.canvasAddRequester(canvas, handle, typeof p.home === 'string' ? p.home : undefined, verifyTarget)
        if (!added.ok) return added
        if (!before.has(handle)) {
          onUndo(() => {
            const check = verifyTarget()
            if (!check.ok) throw new Error(check.error)
            return this.d.canvasRemoveRequester!(canvas, handle, verifyTarget)
          })
        }
        return { ok: true, result: { canvas, handle, home: added.home, by: `builder-blueprint ${entry.id}` } }
      }
      if (!before.has(handle)) return { ok: false, error: `${handle} is not a requester of canvas ${canvas}` }
      // Removing a requester from its last link forgets its pinned home; capture it so undo puts the same home back.
      const home = this.d.canvasCliHome?.(handle)
      if (!this.d.canvasRemoveRequester(canvas, handle, verifyTarget)) return { ok: false, error: `${handle} could not be removed from canvas ${canvas}` }
      onUndo(async () => {
        const check = verifyTarget()
        if (!check.ok) throw new Error(check.error)
        const restored = await this.d.canvasAddRequester!(canvas, handle, home, verifyTarget)
        if (!restored.ok) throw new Error(restored.error)
        return true
      })
      return { ok: true, result: { canvas, handle, ...(home !== undefined ? { home } : {}), by: `builder-blueprint ${entry.id}` } }
    }
    const teamId = resolve(p.team)
    const team = teamId === undefined ? undefined : this.d.team(teamId)
    if (teamId === undefined || team === undefined) return { ok: false, error: `no team ${String(p.team)}` }
    const canvas = team.settings.canvas
    if (canvas === undefined) return { ok: false, error: `team ${teamId} is bound to no canvas` }
    if (input.op === 'member.add') {
      const session = p.session as string
      const before = team.settings.profiles
      const joined = await this.d.canvasAddLocal(canvas, session)
      if (!joined.ok) return joined
      onUndo(() => this.d.canvasRemoveLocal(canvas, session))
      if (p.profile !== undefined) {
        const profile = parseProfile(p.profile)
        if (typeof profile === 'string') return { ok: false, error: profile }
        const saved = team.saveSettings({ profiles: { ...before, [session]: profile } }, by)
        if (!saved.ok) return saved
        history(team, `member:${session}`, note)
        onUndo(() => { const ok = team.saveSettings({ profiles: before }, by).ok; if (ok) history(team, `member:${session}`, `${drafted}失败，已撤回`); return ok })
      }
      return { ok: true, result: { teamId, session } }
    }
    if (input.op === 'member.retire') {
      // Owner ruling 2026-11-18: the team builder may take a member off a team. Only a local member, never the router, and
      // never one working on a ticket (its work would be cut off): the owner stops or finishes that ticket first.
      const seatId = p.seatId as string
      const session = team.memberOfSeat(seatId)
      if (session === undefined) return { ok: false, error: `seat ${seatId} is not on team ${teamId} now` }
      if (session === team.settings.router) return { ok: false, error: `seat ${seatId} is the team's router: a team keeps its router (bind another one first)` }
      if (session.includes('/')) return { ok: false, error: `seat ${seatId} is a member on another host: remove it on the canvas` }
      const ticket = team.ticketOf?.(session)
      if (ticket !== undefined) return { ok: false, error: `seat ${seatId} is working on ticket ${ticket}: stop or finish it first` }
      if (!this.d.canvasRemoveLocal(canvas, session)) return { ok: false, error: `seat ${seatId} could not be taken off canvas ${canvas}` }
      onUndo(async () => (await this.d.canvasAddLocal(canvas, session)).ok)
      return { ok: true, result: { teamId, seatId, session } }
    }
    // #808 P3: the team's outbound approvers (they may decide outbound cards for the owner; never their own). The team's own
    // checks apply (saveSettings): not the router, at most 10.
    // #808 P4: other team settings, through the team's own checks; the undo writes back each named key's previous value.
    if (input.op === 'team.settings.set') {
      const raw = Object.fromEntries(Object.entries(p).filter(([k]) => k !== 'team'))
      const now = team.settings as unknown as Record<string, unknown>
      const before: Record<string, unknown> = {}
      for (const key of Object.keys(raw)) before[key] = key === 'sources' ? { a2a: (now.sources as { a2a: boolean }).a2a } : now[key] === undefined && key === 'reviewer' ? null : now[key]
      const saved = team.saveSettings(raw, by)
      if (!saved.ok) return saved
      onUndo(() => team.saveSettings(before, by).ok)
      return { ok: true, result: { teamId, settings: Object.keys(raw).join(','), by: `builder-blueprint ${entry.id}` } }
    }
    if (input.op === 'team.approvers.set') {
      const before = team.settings.approvers ?? []
      const list = p.approvers as string[]
      const saved = team.saveSettings({ approvers: list.length === 0 ? null : list }, by)
      if (!saved.ok) return saved
      onUndo(() => team.saveSettings({ approvers: before.length === 0 ? null : [...before] }, by).ok)
      return { ok: true, result: { teamId, approvers: list.join(',') || '(none)', by: `builder-blueprint ${entry.id}` } }
    }
    if (input.op === 'team.github.set') {
      const s = team.settings
      const before = { enabled: s.sources?.github ?? false, allowed: s.allowed?.github ?? [], github: s.github }
      const raw: Record<string, unknown> = {}
      if ('enabled' in p) raw.sources = { github: p.enabled }
      if ('allowed' in p) raw.allowed = { github: p.allowed }
      if ('repos' in p || 'intake' in p) {
        const repos = 'repos' in p ? p.repos as string[] : before.github?.repos
        if (repos === undefined) return { ok: false, error: `team ${teamId} follows no repository yet: give repos with intake` }
        raw.github = repos.length === 0 ? null : { repos, intake: 'intake' in p ? p.intake : before.github?.intake ?? 'mention' }
      }
      const saved = team.saveSettings(raw, by)
      if (!saved.ok) return saved
      onUndo(() => team.saveSettings({ sources: { github: before.enabled }, allowed: { github: before.allowed }, github: before.github ?? null }, by).ok)
      return { ok: true, result: { teamId, github: 'set' } }
    }
    // team.rules.set
    const scope = p.scope as string
    if (scope === 'team') {
      const before = team.settings.rules
      const saved = team.saveSettings({ rules: parseRuleList(p.value) }, by)
      if (!saved.ok) return saved
      history(team, 'team', note)
      onUndo(() => { const ok = team.saveSettings({ rules: before }, by).ok; if (ok) history(team, 'team', `${drafted}失败，已恢复到之前的内容`); return ok })
    } else if (scope === 'dispatch') {
      const before = team.settings.dispatch
      const saved = team.saveSettings({ dispatch: p.value as string }, by)
      if (!saved.ok) return saved
      history(team, 'dispatch', note)
      onUndo(() => { const ok = team.saveSettings({ dispatch: before }, by).ok; if (ok) history(team, 'dispatch', `${drafted}失败，已恢复到之前的内容`); return ok })
    } else {
      const seatId = scope.slice('member:'.length)
      const member = team.memberOfSeat(seatId)
      if (member === undefined) return { ok: false, error: `seat ${seatId} is not on team ${teamId} now` }
      const before = team.settings.profiles
      const current = (before[member] ?? {}) as Record<string, unknown>
      const saved = team.saveSettings({ profiles: { ...before, [member]: { ...current, rules: parseRuleList(p.value) } } }, by)
      if (!saved.ok) return saved
      history(team, `member:${member}`, note)
      onUndo(() => { const ok = team.saveSettings({ profiles: before }, by).ok; if (ok) history(team, `member:${member}`, `${drafted}失败，已恢复到之前的内容`); return ok })
    }
    return { ok: true, result: { teamId, scope } }
  }
}
