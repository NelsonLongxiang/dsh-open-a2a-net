/**
 * superagent design v4, PR-B: the a2a team's Policy and SourceScope for the vendored engine.
 *
 * The gate follows upstream docs/002 for the two a2a Sources:
 * - `workbench`: a person — the owner, authenticated by the owner's control credential (the workbench, or the CLI's
 *   `a2a-net superagent request`) — always addressed (direct);
 * - `a2a`: an A2A message to the team's address. A2A callers are agents (a2a-watch D7: a CLI identity proves a key, not a
 *   person), so their Triggers are never human and enter only through the Source's bot list.
 * Strength (upstream docs/002):
 * - explicit: an allowed person addressing the agent, or an allowed person's follow-up on a Thread with tickets;
 * - inferred: an unlisted person's follow-up on such a Thread, or a message from a bot on the Source's bot list that
 *   addresses the agent — never an explicit request, never a stop (the engine refuses `stopNotExplicit`);
 * - not admitted: any other bot, every other message, and every inferred case while the accept mode is `off`.
 * The accept mode (upstream default `observe`): `observe` lets the router assess inferred candidates but records a positive
 * assessment as an ignore that says it would accept; `auto` accepts it on enabled rules it matched.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/policy
 */
import { createHash } from 'node:crypto'
import type { GateResult, Mandate, Policy, PolicyEffect, SourceScope, Thread, Ticket, Trigger } from '../upstream/dsh-superagent/src/core/index.ts'
import { scope as a2aScope } from '../a2a-watch.ts'
import { parseMcpServers, type TeamMcpServer } from './team-mcp.ts'
import { parseObserverDecisionRule, type ObserverDecisionRule } from './observer-decisions.ts'
import { parseAssistantScope, restoreAssistantScope, type AssistantScopeRule } from './assistant-scope.ts'
import { parseAssistantEvents, parseTeamGoal, restoreAssistantEvents, restoreTeamGoal, type AssistantEventsRule, type TeamGoalRule } from './assistant-events.ts'

/** The Sources this host runs. */
export const SOURCES = ['workbench', 'a2a', 'github'] as const
export type SourceName = typeof SOURCES[number]

export type AcceptMode = 'off' | 'observe' | 'auto'

/** Which repositories' issues reach the team, and which issues count (design github-issues G1, G2). */
export interface GithubIntake { readonly repos: readonly string[]; readonly intake: 'mention' | 'all' }
export const GITHUB_REPOS_MAX = 10
/** A remote member: `ref` is `<zone>/<id8>@<fp8>`, `key` the member host's full public key, `url` its base URL. */
/** A member that is not a local session: a session on a served member host, or (pi platform) a Pi seat's CLI handle. */
export interface RemoteMember { readonly ref: string; readonly key: string; readonly url: string; /** docs/design/superagent-pi-platform.md: a Pi seat, reached through its CLI mailbox here. */ readonly platform?: 'pi' }
/** A kind of proactive work the team may take on without being asked (upstream: Policy rules). */
export interface ProactiveRule { readonly name: string; readonly text: string; readonly enabled: boolean }

/** The owner's team settings (owner control route only). */
export interface TeamSettings {
  /**
   * Design v5: the canvas team (a canvas this host owns) that IS the team. The owner composes it in the planning view;
   * the router is one of its local sessions and every other member slot is the member pool. Absent until the owner binds one.
   */
  readonly canvas?: string
  /** The router (upstream's main Session): a local session of the bound canvas; absent until the owner names one. */
  readonly router?: string
  /**
   * The executor's fixed member pool: the bound canvas's local sessions other than the router, one worker slot each (no
   * session is ever opened for a ticket). Derived from the canvas on every read; never written by the owner or stored.
   */
  readonly members: readonly string[]
  /**
   * The bound canvas's members on other hosts: the owner-qualified session ref, the key the canvas pinned for it (from a
   * linked peer's signed card), and that host's base URL as this host knows it (empty while unknown). A report or turn end
   * is accepted only when signed by that key. Derived from the canvas on every read; never stored.
   */
  readonly remoteMembers: readonly RemoteMember[]
  /**
   * This host serving another team host: that host's base URL and pinned key, and the local sessions that work for it.
   * Only that key may assign them work. Written only by the `serve` control action.
   */
  readonly serves?: { readonly url: string; readonly key: string; readonly members: readonly string[]; /** Design v5: the team's canvas id, `<zone>/canvas/<name>@<fp8>`. */ readonly team?: string }
  /**
   * The repository each member works in (`owner/name`), by member (a local session id or a remote member's ref). A ticket
   * the router accepts for a repository goes only to that repository's members; a ticket without one, to any member.
   */
  readonly repos: Readonly<Record<string, string>>
  /** Who may originate work, per Source, in that Source's own identities (upstream: identities are never mapped across Sources). */
  readonly allowed: { readonly workbench: readonly string[]; readonly a2a: readonly string[]; /** GitHub logins whose comments on a followed pull request are a person's. */ readonly github: readonly string[] }
  /** Agents whose messages may become inferred candidates, per Source (only the A2A Source has bots). */
  readonly bots: { readonly a2a: readonly string[] }
  /** Whether inferred candidates are assessed and accepted (upstream accept mode). */
  readonly acceptMode: AcceptMode
  /** Proactive rules: an inferred candidate is accepted only on enabled rules its assessment matched. */
  readonly rules: readonly ProactiveRule[]
  /**
   * The members who may also open tickets (design D15): the pool's local sessions created under the observer preset. Each is
   * an ordinary member in every other way. What it files is an agent's request, never a person's. Derived on every read; never stored.
   */
  readonly observers: readonly string[]
  /** Each member's role and the rules of what it takes, by member (design D1). */
  readonly profiles: Readonly<Record<string, MemberProfile>>
  /** The command that prepares a ticket's directory before its member starts (design reliability R1–R4). */
  readonly prepare?: { readonly command: string; readonly timeoutMs: number }
  /** Which model each role's sessions run (owner 2026-11-10, 对照上游): the router's own, and the members' (an observer follows the member's). Unset leaves a session's own choice alone. */
  readonly models?: { readonly router?: ModelPick; readonly member?: ModelPick }
  /** The owner's own supplement to the presets (owner 2026-11-10, 对照上游): how the team talks, and what delivery looks like. The presets stand; on a clash these lose. */
  readonly prompts?: { readonly communication?: string; readonly delivery?: string }
  /** How many tickets may run at once; 0 is no cap beyond one per member (design reliability R5). */
  readonly maxConcurrent: number
  /** How the router chooses among members (design D3): free text the owner agreed. */
  readonly dispatch: string
  /** Sources that listen. The workbench is on by default; the A2A Source is wired in a later PR. */
  readonly sources: { readonly workbench: boolean; readonly a2a: boolean; readonly github?: boolean }
  /** GitHub issues as a source of requests (design github-issues G1, G2). */
  readonly github?: GithubIntake
  /** Tools the owner granted beyond a role's list, for this team (design tool-requests T1); an observer follows `member`. */
  readonly extraTools?: { readonly router?: readonly string[]; readonly member?: readonly string[] }
  /** Members or observers of this team who may decide outbound cards (design outbound-requests O3); owner-only. */
  readonly approvers?: readonly string[]
  /** Tools the owner keeps from this team's members and observers, on top of the boundary (design tool-requests T6); owner-only. */
  readonly blockedTools?: readonly string[]
  /**
   * Minutes after which an undecided credential-access audit card is closed as 「知道了」 by the host (owner 2026-11-23);
   * absent: CREDENTIAL_ACK_MINUTES_DEFAULT; 0 turns it off. Only that card kind, only that option.
   */
  readonly credentialAckMinutes?: number
  /**
   * #888 D5: the host takes the recommendation of an eligible undecided card after a wait (owner 2026-11-24: off by default;
   * when turned on, P3 only, 30 minutes, no sources). `armedAt` is the host's own stamp, never taken from a request.
   */
  readonly autoApprove?: AutoApprove
  readonly observerDecides?: ObserverDecisionRule
  /** #931 R2b: what the owner lets the observer do through `a2a_user`; off unless set, and the stamp is the host's own. */
  readonly assistantScope?: AssistantScopeRule
  /** #931 R3a: whether the host tells the observer when the team stalls, piles up or waits on a card; off unless the owner turns it on. */
  readonly assistantEvents?: AssistantEventsRule
  /** #931 R3c: team goal statement and cadence for `FOCUS`; absent unless the owner sets one, `updatedAt` is stamped by the host. */
  readonly goal?: TeamGoalRule
  /** How long the router may take over a candidate before its Eval expires (upstream: re-queued twice, then unavailable). */
  readonly evalTimeoutMs: number
  /** Pause processing (upstream docs/003): Sources still record Triggers; Evals, dispatch and replies wait. */
  readonly paused: boolean
  /** superagent-market-progress-roster P1: true turns progress receipts off for the whole team; absent, they are on. */
  readonly progressOff?: true
  /** Observer phase 2 (T5-A): the observer may cast a card into a team session; off unless the owner turns it on. */
  readonly observerCast?: true
  /** #902 S2: the observer may write its own cards (session templates) for named members; off unless the owner turns it on. */
  readonly observerCardDraft?: true
  /** #902 S4: sessions of this team the observer may not cast into; owner-only. */
  readonly castOff?: readonly string[]
  /** #902 S4: the observer may also trigger the router (off: the router takes only insert and queue); owner-only. */
  readonly observerTriggerRouter?: true
  /** T5-B: the idle sweep (overdue waits, orphan stops, no self-check record) adds health problems; off unless the owner turns it on. */
  readonly idleSweep?: true
  /** T8: true pushes the router's and observer's decision cards to the market (a rule change: the owner turns it on). Absent: off. */
  readonly decisionPush?: true
  /** Who reviews the team's pull requests: one A2A address the owner set and linked (design D5). Absent: nobody is asked. */
  readonly reviewer?: string
  /** The team's MCP servers (design superagent-team-mcp M1). Their tokens are never settings: the host holds them in memory. */
  readonly mcp?: readonly TeamMcpServer[]
  /** Owner-declared host market MCP server names per personal-assistant session; never inherited from member MCP. */
  readonly assistantMcpServers?: Readonly<Record<string, readonly string[]>>
  /** #971: true lets personal-assistant seats propose confirmation cards via `a2a_assistant_decision_propose` (owner-only). Absent: off. */
  readonly assistantCardPropose?: true
}

/** A member's role and what it takes. */
export interface MemberProfile { readonly role?: string; readonly rules: readonly ProactiveRule[] }
/** One model a role's sessions run: what DSH's session/selectModel takes. */
export interface ModelPick { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
export const PROVIDER_MAX = 100, MODEL_MAX = 200, EFFORT_MAX = 20
export const ROLE_MAX = 200, DISPATCH_MAX = 4_000, PREPARE_MAX = 4_000, PROMPT_MAX = 4_000

/** Read one model pick, or why it is not one. */
const parseModel = (raw: unknown): ModelPick | string => {
  if (raw === null || raw === '') return undefined as unknown as ModelPick
  if (typeof raw !== 'object') return 'a model is { provider, model, reasoningEffort? }'
  const { provider, model, reasoningEffort } = raw as Record<string, unknown>
  if (typeof provider !== 'string' || provider === '' || provider.length > PROVIDER_MAX) return `provider is required, at most ${String(PROVIDER_MAX)} characters`
  if (typeof model !== 'string' || model === '' || model.length > MODEL_MAX) return `model is required, at most ${String(MODEL_MAX)} characters`
  if (reasoningEffort !== undefined && (typeof reasoningEffort !== 'string' || reasoningEffort.length > EFFORT_MAX)) return 'reasoningEffort is a short word'
  return { provider, model, ...(reasoningEffort !== undefined ? { reasoningEffort } : {}) }
}

/** A canvas team name as the canvas store takes it: 1–40 characters, no `/`, not all digits, no surrounding space. */
export const validCanvasName = (name: unknown): name is string =>
  typeof name === 'string' && name !== '' && name.length <= 40 && name.trim() === name && !name.includes('/') && !/^\d+$/.test(name) && !/@[0-9a-f]{8}$/.test(name)

/** A repository as GitHub names it: `owner/name`. */
export const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}$/

/** The workbench actor id: the owner, the only person the workbench control route serves. */
export const WORKBENCH_OWNER = 'owner'
/** The actor of a request sent with the owner's credential from the terminal: an ordinary message, not a person (owner 2026-11-08). */
export const WORKBENCH_CLI = 'cli'
/** How many requests an observer may have open at once: it acts on its own judgement, and a loop must not fill the team's queue. */
export const OBSERVER_OPEN_MAX = 5
const OBSERVER_ACTOR = 'observer:'
/** The workbench actor of a request an observer filed: the session is in the id, so a removed observer's tickets can be told. */
export const observerActor = (session: string): string => `${OBSERVER_ACTOR}${session}`
/** The observer a workbench actor id names, if it names one. */
export const observerOfActor = (actor: string): string | undefined => actor.startsWith(OBSERVER_ACTOR) ? actor.slice(OBSERVER_ACTOR.length) : undefined
const MEMBER_ACTOR = 'member:'
/** #717: the workbench actor of a request a plain member proposed (a local session id, or a remote member's ref). */
export const memberActor = (member: string): string => `${MEMBER_ACTOR}${member}`
/** The member a workbench actor id names, if it names one. */
export const memberOfActor = (actor: string): string | undefined => actor.startsWith(MEMBER_ACTOR) ? actor.slice(MEMBER_ACTOR.length) : undefined
/** Which kind of agent filed a workbench request of its own (D15, #717), if one did: such a request is never a person's. */
export const proposerKind = (actor: { source: string; id: string }): 'observer' | 'member' | undefined =>
  actor.source !== 'workbench' ? undefined : observerOfActor(actor.id) !== undefined ? 'observer' : memberOfActor(actor.id) !== undefined ? 'member' : undefined

/** The credential-access audit card's auto-acknowledge delay when the team sets none (owner 2026-11-23). */
export const CREDENTIAL_ACK_MINUTES_DEFAULT = 15

export const DEFAULT_SETTINGS: TeamSettings = {
  members: [],
  remoteMembers: [],
  repos: {},
  allowed: { workbench: [WORKBENCH_OWNER], a2a: [], github: [] },
  bots: { a2a: [] },
  acceptMode: 'observe',
  rules: [],
  observers: [],
  maxConcurrent: 0,
  profiles: {},
  dispatch: '',
  sources: { workbench: true, a2a: false, github: false },
  evalTimeoutMs: 10 * 60_000,
  paused: false,
}

/** A rule list, normalized, or the first problem with it. */
function parseRules(value: unknown, where: string): readonly ProactiveRule[] | string {
  if (!Array.isArray(value) || value.length > 32) return `${where} must be a list of at most 32 rules`
  const seen = new Set<string>()
  const parsedRules: ProactiveRule[] = []
  for (const rule of value as unknown[]) {
    const x = (rule ?? {}) as Record<string, unknown>
    if (typeof x.name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(x.name) || seen.has(x.name)) return 'each rule needs a unique name of lowercase letters, digits and dashes'
    if (typeof x.text !== 'string' || x.text.trim() === '' || x.text.length > 2_000) return `rule ${x.name} needs a text of at most 2000 characters`
    if (x.enabled !== undefined && typeof x.enabled !== 'boolean') return `rule ${x.name}: enabled must be true or false`
    seen.add(x.name)
    parsedRules.push({ name: x.name, text: x.text.trim(), enabled: x.enabled !== false })
  }
  return parsedRules
}

/** Validate an owner's settings write; returns the normalized settings or the first problem. */
const BAD = Symbol('bad prompt')

/** #888 D5: router, observer and ticket cards. A ticket card is taken through a host note on the ticket (src/superagent/host/auto-decision.ts), never through the engine. */
export const AUTO_APPROVE_SOURCES = ['router', 'observer', 'ticket'] as const
export interface AutoApprove {
  readonly enabled: boolean
  readonly levels: readonly ('P2' | 'P3')[]
  readonly sources: readonly (typeof AUTO_APPROVE_SOURCES)[number][]
  readonly afterMinutes: number
  readonly perHour: number
  /** When the current rules took effect (host stamp): a card waits from the later of its own time and this. */
  readonly armedAt?: string
}
/** Owner 2026-11-24: what turning it on starts from. */
export const AUTO_APPROVE_DEFAULT: AutoApprove = { enabled: false, levels: ['P3'], sources: [], afterMinutes: 30, perHour: 10 }

function parseAutoApprove(raw: unknown, current: AutoApprove | undefined): AutoApprove | undefined | string {
  if (raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'autoApprove must be an object'
  const r = raw as Record<string, unknown>
  const base = current ?? AUTO_APPROVE_DEFAULT
  const enabled = 'enabled' in r ? r.enabled : base.enabled
  if (typeof enabled !== 'boolean') return 'autoApprove.enabled must be true or false'
  const list = <T extends string>(key: string, allowed: readonly T[], fallback: readonly T[]): T[] | string => {
    if (!(key in r)) return [...fallback]
    const v = r[key]
    if (!Array.isArray(v) || v.some(x => typeof x !== 'string' || !allowed.includes(x as T)) || new Set(v).size !== v.length) return `autoApprove.${key} must be distinct values from ${allowed.join(', ')}`
    // #894 review N2: kept in one order, so the same rule compares equal however it was written.
    return allowed.filter(x => (v as string[]).includes(x))
  }
  const levels = list('levels', ['P2', 'P3'] as const, base.levels)
  if (typeof levels === 'string') return levels
  const sources = list('sources', AUTO_APPROVE_SOURCES, base.sources)
  if (typeof sources === 'string') return sources
  const int = (key: string, min: number, max: number, fallback: number): number | string => {
    const v = key in r ? r[key] : fallback
    return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : `autoApprove.${key} must be a whole number from ${String(min)} to ${String(max)}`
  }
  const afterMinutes = int('afterMinutes', 15, 1440, base.afterMinutes)
  if (typeof afterMinutes === 'string') return afterMinutes
  const perHour = int('perHour', 1, 60, base.perHour)
  if (typeof perHour === 'string') return perHour
  // A request never sets armedAt: the current stamp is kept, and the host decides on save whether it moves.
  return { enabled, levels, sources, afterMinutes, perHour, ...(current?.armedAt !== undefined ? { armedAt: current.armedAt } : {}) }
}

/**
 * #888 D5 B-D5-2: the stamp the new rules take effect from. Turning it on, or any widening (a new level or source, a shorter
 * wait, a higher hourly cap), restamps it now, so a backlog is never taken at once; tightening keeps it.
 */
export function armAutoApprove(previous: AutoApprove | undefined, next: AutoApprove | undefined, now: string): AutoApprove | undefined {
  if (next === undefined) return undefined
  const { armedAt: _drop, ...rest } = next
  if (!next.enabled) return rest
  const before = previous?.enabled === true ? previous : undefined
  const wider = before === undefined || before.armedAt === undefined
    || next.levels.some(level => !before.levels.includes(level)) || next.sources.some(source => !before.sources.includes(source))
    || next.afterMinutes < before.afterMinutes || next.perHour > before.perHour
  return { ...rest, armedAt: wider ? now : before.armedAt }
}

export function parseSettings(raw: unknown, current: TeamSettings): { ok: true; settings: TeamSettings } | { ok: false; error: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'settings must be an object' }
  const r = raw as Record<string, unknown>
  const list = (value: unknown, name: string): readonly string[] | string => {
    if (!Array.isArray(value) || value.some(v => typeof v !== 'string' || v.trim() === '' || /\s/.test(v))) return `${name} must be a list of identities`
    return [...new Set(value as string[])]
  }
  let canvas = current.canvas
  if ('canvas' in r) {
    if (r.canvas === null || r.canvas === '') canvas = undefined
    else if (validCanvasName(r.canvas)) canvas = r.canvas
    else return { ok: false, error: 'canvas must be the name of a canvas team on this host, or null to unbind' }
  }
  let router = current.router
  if ('router' in r) {
    if (r.router === null || r.router === '') router = undefined
    else if (typeof r.router === 'string' && !/\s/.test(r.router)) router = r.router
    else return { ok: false, error: 'router must be a session id, or null to clear' }
  }
  const allowedRaw = (r.allowed ?? {}) as Record<string, unknown>
  const workbench = 'workbench' in allowedRaw ? list(allowedRaw.workbench, 'allowed.workbench') : current.allowed.workbench
  const a2a = 'a2a' in allowedRaw ? list(allowedRaw.a2a, 'allowed.a2a') : current.allowed.a2a
  if (typeof workbench === 'string') return { ok: false, error: workbench }
  if (typeof a2a === 'string') return { ok: false, error: a2a }
  const github = 'github' in allowedRaw ? list(allowedRaw.github, 'allowed.github') : current.allowed.github
  if (typeof github === 'string') return { ok: false, error: github }
  const sourcesRaw = (r.sources ?? {}) as Record<string, unknown>
  const flag = (name: SourceName): boolean | string => !(name in sourcesRaw) ? current.sources[name] ?? false : typeof sourcesRaw[name] === 'boolean' ? sourcesRaw[name] as boolean : `sources.${name} must be true or false`
  const wb = flag('workbench'), a = flag('a2a'), gh = flag('github')
  if (typeof wb === 'string') return { ok: false, error: wb }
  if (typeof a === 'string') return { ok: false, error: a }
  if (typeof gh === 'string') return { ok: false, error: gh }
  // Design tool-requests T1: what the owner granted; a named role replaces its list, an unnamed one keeps what is saved.
  let extraTools = current.extraTools
  if ('extraTools' in r) {
    if (r.extraTools === null) extraTools = undefined
    else {
      const raw = (r.extraTools ?? {}) as Record<string, unknown>
      const next: { router?: readonly string[]; member?: readonly string[] } = { ...(current.extraTools ?? {}) }
      for (const key of ['router', 'member'] as const) {
        if (!(key in raw)) continue
        const names = Array.isArray(raw[key]) ? [...new Set((raw[key] as unknown[]).map(x => String(x).trim()).filter(x => x !== ''))] : undefined
        if (names === undefined || names.length > 20 || names.some(x => !/^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(x))) return { ok: false, error: `extraTools.${key} must list at most 20 tool names` }
        if (names.length === 0) delete next[key]; else next[key] = names
      }
      extraTools = next.router === undefined && next.member === undefined ? undefined : next
    }
  }
  let approvers = current.approvers
  if ('approvers' in r) {
    const raw = r.approvers
    if (raw === null || (Array.isArray(raw) && raw.length === 0)) approvers = undefined
    else if (!Array.isArray(raw) || raw.length > 10 || raw.some(x => typeof x !== 'string' || !/^session-[A-Za-z0-9-]{1,64}$/.test(x))) return { ok: false, error: 'approvers must list at most 10 session ids of this team\'s members or observers' }
    else approvers = [...new Set(raw as string[])]
  }
  let castOff = current.castOff
  if ('castOff' in r) {
    const raw = r.castOff
    if (raw === null || (Array.isArray(raw) && raw.length === 0)) castOff = undefined
    else if (!Array.isArray(raw) || raw.length > 64 || raw.some(x => typeof x !== 'string' || !/^session-[A-Za-z0-9-]{1,64}$/.test(x))) return { ok: false, error: 'castOff must list at most 64 session ids of this team' }
    else castOff = [...new Set(raw as string[])]
  }
  let observerDecides = current.observerDecides
  if ('observerDecides' in r) {
    const parsed = parseObserverDecisionRule(r.observerDecides)
    if (typeof parsed === 'string') return { ok: false, error: parsed }
    observerDecides = parsed
  }
  let assistantScope = current.assistantScope
  if ('assistantScope' in r) {
    const parsed = parseAssistantScope(r.assistantScope)
    if (typeof parsed === 'string') return { ok: false, error: parsed }
    // A request never sets the stamp: what is kept is the current one, and the host decides on save whether it moves.
    assistantScope = parsed === undefined ? undefined : { ...parsed, ...(current.assistantScope?.armedAt !== undefined ? { armedAt: current.assistantScope.armedAt } : {}) }
  }
  let assistantEvents = current.assistantEvents
  if ('assistantEvents' in r) {
    const parsed = parseAssistantEvents(r.assistantEvents)
    if (typeof parsed === 'string') return { ok: false, error: parsed }
    assistantEvents = parsed
  }
  let goal = current.goal
  if ('goal' in r) {
    const parsed = parseTeamGoal(r.goal)
    if (typeof parsed === 'string') return { ok: false, error: parsed }
    // A request never sets updatedAt: keep the current stamp here, and the host stamps on save if changed.
    goal = parsed === undefined ? undefined : { ...parsed, ...(current.goal?.updatedAt !== undefined ? { updatedAt: current.goal.updatedAt } : {}) }
  }
  let autoApprove = current.autoApprove
  if ('autoApprove' in r) {
    const parsed = parseAutoApprove(r.autoApprove, current.autoApprove)
    if (typeof parsed === 'string') return { ok: false, error: parsed }
    autoApprove = parsed
  }
  let credentialAckMinutes = current.credentialAckMinutes
  if ('credentialAckMinutes' in r) {
    const raw = r.credentialAckMinutes
    if (raw === null) credentialAckMinutes = undefined
    else if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 1440) return { ok: false, error: 'credentialAckMinutes is whole minutes from 0 (off) to 1440' }
    else credentialAckMinutes = raw
  }
  let blockedTools = current.blockedTools
  if ('blockedTools' in r) {
    const raw = r.blockedTools
    if (raw === null || (Array.isArray(raw) && raw.length === 0)) blockedTools = undefined
    else if (!Array.isArray(raw) || raw.length > 40 || raw.some(x => typeof x !== 'string' || !/^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(x))) return { ok: false, error: 'blockedTools must list at most 40 tool names' }
    else blockedTools = [...new Set(raw as string[])]
  }
  // Design github-issues G1, G2: the repositories whose issues reach the team, and which issues count.
  let githubIntake = current.github
  if ('github' in r) {
    if (r.github === null) githubIntake = undefined
    else {
      const g = (r.github ?? {}) as Record<string, unknown>
      const repos = Array.isArray(g.repos) ? [...new Set(g.repos.map(x => String(x).trim()).filter(x => x !== ''))] : undefined
      if (repos === undefined || repos.length > GITHUB_REPOS_MAX || repos.some(x => !REPO_RE.test(x))) return { ok: false, error: `github.repos must list at most ${String(GITHUB_REPOS_MAX)} repositories as owner/name` }
      const intake = g.intake === undefined ? 'mention' : g.intake
      if (intake !== 'mention' && intake !== 'all') return { ok: false, error: 'github.intake must be mention or all' }
      githubIntake = { repos, intake }
    }
  }
  const evalTimeoutMs = 'evalTimeoutMs' in r ? r.evalTimeoutMs : current.evalTimeoutMs
  if (typeof evalTimeoutMs !== 'number' || !Number.isSafeInteger(evalTimeoutMs) || evalTimeoutMs < 30_000 || evalTimeoutMs > 24 * 3_600_000) return { ok: false, error: 'evalTimeoutMs must be 30000–86400000' }
  let reviewer = current.reviewer
  if ('reviewer' in r) {
    if (r.reviewer === null || r.reviewer === '') reviewer = undefined
    else if (typeof r.reviewer === 'string' && /^[^\s/@]+(\/[^\s/@]+){1,2}(@[0-9a-f]{8})?$/.test(r.reviewer)) reviewer = r.reviewer
    else return { ok: false, error: 'reviewer must be an A2A address, or null to clear' }
  }
  const paused = 'paused' in r ? r.paused : current.paused
  const progressOff = 'progressOff' in r ? r.progressOff : current.progressOff
  const observerCast = 'observerCast' in r ? r.observerCast : current.observerCast
  const observerCardDraft = 'observerCardDraft' in r ? r.observerCardDraft : current.observerCardDraft
  const observerTriggerRouter = 'observerTriggerRouter' in r ? r.observerTriggerRouter : current.observerTriggerRouter
  const idleSweep = 'idleSweep' in r ? r.idleSweep : current.idleSweep
  const decisionPush = 'decisionPush' in r ? r.decisionPush : current.decisionPush
  const assistantCardPropose = 'assistantCardPropose' in r ? r.assistantCardPropose : current.assistantCardPropose
  let prepare = current.prepare
  if ('prepare' in r) {
    if (r.prepare === null || r.prepare === '') prepare = undefined
    else {
      const p = (r.prepare ?? {}) as Record<string, unknown>
      const command = typeof p.command === 'string' ? p.command.trim() : ''
      // A write names minutes; the stored settings keep milliseconds.
      const minutes = p.timeoutMinutes !== undefined ? p.timeoutMinutes : typeof p.timeoutMs === 'number' ? p.timeoutMs / 60_000 : 10
      if (command === '' || command.length > PREPARE_MAX) return { ok: false, error: `prepare.command is required, at most ${String(PREPARE_MAX)} characters` }
      if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > 30) return { ok: false, error: 'prepare.timeoutMinutes must be 1–30' }
      prepare = { command, timeoutMs: minutes * 60_000 }
    }
  }
  const maxConcurrent = 'maxConcurrent' in r ? r.maxConcurrent : current.maxConcurrent ?? 0
  if (typeof maxConcurrent !== 'number' || !Number.isInteger(maxConcurrent) || maxConcurrent < 0 || maxConcurrent > 64) return { ok: false, error: 'maxConcurrent must be an integer 0–64' }
  // Which model each role's sessions run (owner 2026-11-10): absent leaves a session's own choice alone.
  let models = current.models
  if ('models' in r) {
    if (r.models === null || r.models === '') models = undefined
    else {
      const raw = (r.models ?? {}) as Record<string, unknown>
      // A named key is a pick or '' to clear that one (#566 fifth round, the prompts shape); unnamed keeps what is saved.
      const read = (key: 'router' | 'member', wasNamed: boolean): ModelPick | string | undefined => {
        if (!wasNamed) return current.models?.[key]
        if (raw[key] === '' || raw[key] === null) return undefined
        return parseModel(raw[key]) as ModelPick | string
      }
      const router = read('router', 'router' in raw), member = read('member', 'member' in raw)
      if (typeof router === 'string') return { ok: false, error: `models.router: ${router}` }
      if (typeof member === 'string') return { ok: false, error: `models.member: ${member}` }
      models = router === undefined && member === undefined ? undefined : { ...(router !== undefined ? { router } : {}), ...(member !== undefined ? { member } : {}) }
    }
  }
  // superagent-team-mcp M1: the team's MCP servers; the write replaces the list, null or '' clears it, unset keeps it.
  let mcp = current.mcp
  if ('mcp' in r) {
    const parsed = parseMcpServers(r.mcp)
    if (!parsed.ok) return { ok: false, error: parsed.error }
    mcp = parsed.servers
  }
  let assistantMcpServers = current.assistantMcpServers
  if ('assistantMcpServers' in r) {
    if (r.assistantMcpServers === null) assistantMcpServers = undefined
    else {
      const value = r.assistantMcpServers
      if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 40) return { ok: false, error: 'assistantMcpServers must map assistant sessions to host market server names' }
      const entries: Array<[string, readonly string[]]> = []
      for (const [session, names] of Object.entries(value)) {
        if (session.trim() === '' || /\s/.test(session) || !Array.isArray(names) || names.length > 20 || names.some(name => typeof name !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name) || name.includes('__') || name === 'ygl')) return { ok: false, error: 'assistantMcpServers requires session identities and non-ygl host market server names' }
        entries.push([session, [...new Set(names as string[])]])
      }
      assistantMcpServers = Object.fromEntries(entries)
    }
  }
  // The owner's prompt supplements (owner 2026-11-10): what the team adds to the presets; empty is empty, unset keeps what is.
  let prompts = current.prompts
  if ('prompts' in r) {
    if (r.prompts === null || r.prompts === '') prompts = undefined
    else {
      const raw = (r.prompts ?? {}) as Record<string, unknown>
      // A named key must be text; an empty string clears that one (#567 second review). A key the write does not name
      // keeps what is saved, or counts as absent when nothing is saved yet - never a refusal.
      const read = (key: 'communication' | 'delivery', currentText: string | undefined): string | undefined | typeof BAD => {
        if (!(key in raw)) return currentText
        if (typeof raw[key] !== 'string') return BAD
        return raw[key] as string
      }
      const named = (key: 'communication' | 'delivery'): boolean => key in raw
      const communication = read('communication', current?.prompts?.communication), delivery = read('delivery', current?.prompts?.delivery)
      if (communication === BAD || delivery === BAD) return { ok: false, error: 'prompts.communication and prompts.delivery are text' }
      const max = (text: string | undefined, key: 'communication' | 'delivery'): string | undefined => text !== undefined && text.length > PROMPT_MAX ? `prompts.${key} is at most ${String(PROMPT_MAX)} characters` : undefined
      const tooLong = max(communication, 'communication') ?? max(delivery, 'delivery')
      if (tooLong !== undefined) return { ok: false, error: tooLong }
      const kept = (text: string | undefined, wasNamed: boolean): string | undefined => text === undefined ? undefined : wasNamed && text === '' ? undefined : text
      const nextCommunication = kept(communication, named('communication')), nextDelivery = kept(delivery, named('delivery'))
      prompts = nextCommunication === undefined && nextDelivery === undefined ? undefined : { ...(nextCommunication !== undefined ? { communication: nextCommunication } : {}), ...(nextDelivery !== undefined ? { delivery: nextDelivery } : {}) }
    }
  }
  if (typeof paused !== 'boolean') return { ok: false, error: 'paused must be true or false' }
  if (progressOff !== undefined && typeof progressOff !== 'boolean') return { ok: false, error: 'progressOff must be true or false' }
  if (observerCast !== undefined && typeof observerCast !== 'boolean') return { ok: false, error: 'observerCast must be true or false' }
  if (observerCardDraft !== undefined && typeof observerCardDraft !== 'boolean') return { ok: false, error: 'observerCardDraft must be true or false' }
  if (observerTriggerRouter !== undefined && typeof observerTriggerRouter !== 'boolean') return { ok: false, error: 'observerTriggerRouter must be true or false' }
  if (idleSweep !== undefined && typeof idleSweep !== 'boolean') return { ok: false, error: 'idleSweep must be true or false' }
  if (decisionPush !== undefined && typeof decisionPush !== 'boolean') return { ok: false, error: 'decisionPush must be true or false' }
  if (assistantCardPropose !== undefined && typeof assistantCardPropose !== 'boolean') return { ok: false, error: 'assistantCardPropose must be true or false' }
  const botsRaw = (r.bots ?? {}) as Record<string, unknown>
  if (Object.keys(botsRaw).some(name => name !== 'a2a')) return { ok: false, error: 'only the a2a Source has a bot list' }
  const bots = 'a2a' in botsRaw ? list(botsRaw.a2a, 'bots.a2a') : current.bots.a2a
  if (typeof bots === 'string') return { ok: false, error: bots }
  const acceptMode = 'acceptMode' in r ? r.acceptMode : current.acceptMode
  if (acceptMode !== 'off' && acceptMode !== 'observe' && acceptMode !== 'auto') return { ok: false, error: 'acceptMode must be off, observe or auto' }
  let rules = current.rules
  if ('rules' in r) {
    const parsed = parseRules(r.rules, 'rules')
    if (typeof parsed === 'string') return { ok: false, error: parsed }
    rules = parsed
  }
  if ('members' in r || 'remoteMembers' in r) return { ok: false, error: 'the team is a canvas team: add or remove members on the canvas (planning view 建队), then bind it here with canvas and router' }
  if ('serves' in r) return { ok: false, error: 'serving a team is set by its own action (serve), which pins the peer key' }
  // The pool is the bound canvas's, which the host derives; a settings write never names members.
  const members = current.members
  // A member's repository: named explicitly here, or kept from the current settings while it is still a member.
  const memberIds = new Set([...members, ...current.remoteMembers.map(m => m.ref)])
  let repos: Record<string, string>
  if ('repos' in r) {
    if (r.repos === null || typeof r.repos !== 'object' || Array.isArray(r.repos)) return { ok: false, error: 'repos maps a member to its repository (owner/name)' }
    repos = {}
    for (const [member, repo] of Object.entries(r.repos as Record<string, unknown>)) {
      if (!memberIds.has(member)) return { ok: false, error: `repos: ${member} is not a member` }
      if (typeof repo !== 'string' || !REPO_RE.test(repo)) return { ok: false, error: `repos: ${member} needs a repository as owner/name` }
      repos[member] = repo
    }
  } else repos = Object.fromEntries(Object.entries(current.repos ?? {}).filter(([member]) => memberIds.has(member)))
  // A member's profile: as repos, named explicitly here or kept while it is still a member.
  let profiles: Record<string, MemberProfile>
  if ('profiles' in r) {
    if (r.profiles === null || typeof r.profiles !== 'object' || Array.isArray(r.profiles)) return { ok: false, error: 'profiles maps a member to its role and rules' }
    profiles = {}
    for (const [member, value] of Object.entries(r.profiles as Record<string, unknown>)) {
      if (!memberIds.has(member)) return { ok: false, error: `profiles: ${member} is not a member` }
      const x = (value ?? {}) as Record<string, unknown>
      const role = x.role === undefined || x.role === null ? '' : x.role
      if (typeof role !== 'string' || role.length > ROLE_MAX) return { ok: false, error: `profiles: ${member} needs a role of at most ${String(ROLE_MAX)} characters` }
      const memberRules = parseRules(x.rules ?? [], `profiles: ${member} rules`)
      if (typeof memberRules === 'string') return { ok: false, error: memberRules }
      if (role.trim() === '' && memberRules.length === 0) continue
      profiles[member] = { ...(role.trim() !== '' ? { role: role.trim() } : {}), rules: memberRules }
    }
  } else profiles = Object.fromEntries(Object.entries(current.profiles ?? {}).filter(([member]) => memberIds.has(member)))
  if ('observers' in r) return { ok: false, error: 'an observer is a session created under the superagent-observer preset: add one to the canvas team' }
  const observers = current.observers ?? []
  const dispatch = 'dispatch' in r ? r.dispatch : current.dispatch ?? ''
  if (typeof dispatch !== 'string' || dispatch.length > DISPATCH_MAX) return { ok: false, error: `dispatch must be text of at most ${String(DISPATCH_MAX)} characters` }
  return { ok: true, settings: { ...(autoApprove !== undefined ? { autoApprove } : {}), ...(observerDecides !== undefined ? { observerDecides } : {}), ...(assistantScope !== undefined ? { assistantScope } : {}), ...(assistantEvents !== undefined ? { assistantEvents } : {}), ...(goal !== undefined ? { goal } : {}), ...(credentialAckMinutes !== undefined ? { credentialAckMinutes } : {}), ...(canvas !== undefined ? { canvas } : {}), ...(router !== undefined ? { router } : {}), ...(reviewer !== undefined ? { reviewer } : {}), members, remoteMembers: current.remoteMembers, ...(current.serves !== undefined ? { serves: current.serves } : {}), repos, allowed: { workbench, a2a, github }, bots: { a2a: bots }, acceptMode, rules, observers, profiles, dispatch: dispatch.trim(), maxConcurrent, ...(prepare !== undefined ? { prepare } : {}), ...(models !== undefined ? { models } : {}), ...(prompts !== undefined ? { prompts } : {}), sources: { workbench: wb, a2a: a, github: gh }, ...(githubIntake !== undefined ? { github: githubIntake } : {}), ...(extraTools !== undefined ? { extraTools } : {}), ...(approvers !== undefined ? { approvers } : {}), ...(blockedTools !== undefined ? { blockedTools } : {}), evalTimeoutMs, paused, ...(progressOff === true ? { progressOff: true as const } : {}), ...(observerCast === true ? { observerCast: true as const } : {}), ...(observerCardDraft === true ? { observerCardDraft: true as const } : {}), ...(observerTriggerRouter === true ? { observerTriggerRouter: true as const } : {}), ...(castOff !== undefined ? { castOff } : {}), ...(idleSweep === true ? { idleSweep: true as const } : {}), ...(decisionPush === true ? { decisionPush: true as const } : {}), ...(mcp !== undefined ? { mcp } : {}), ...(assistantMcpServers !== undefined ? { assistantMcpServers } : {}), ...(assistantCardPropose === true ? { assistantCardPropose: true as const } : {}) } }
}

const QUALIFIED_REF = /^[^/\s@]+\/[0-9a-f]{8}@[0-9a-f]{8}$/
const validUrl = (url: unknown): url is string => { try { const u = new URL(String(url)); return (u.protocol === 'http:' || u.protocol === 'https:') && u.origin === String(url) } catch { return false } }
const validKey = (key: unknown): key is string => typeof key === 'string' && /^[A-Za-z0-9+/]{40,}={0,2}$/.test(key)
/** One pinned remote member, or undefined when malformed. */
export function parseRemoteMember(raw: unknown): RemoteMember | undefined {
  const r = (raw ?? {}) as Record<string, unknown>
  return typeof r.ref === 'string' && QUALIFIED_REF.test(r.ref) && validKey(r.key) && validUrl(r.url) ? { ref: r.ref, key: r.key, url: r.url } : undefined
}

/**
 * Settings as stored: the owner fields plus the served team only the host's own action writes. The pool is never stored
 * (design v5: it is the bound canvas's); a v4 file's members and remote members are dropped on load, and its repositories
 * are kept for the members the canvas still has.
 */
export function parseStoredSettings(raw: unknown): { ok: true; settings: TeamSettings } | { ok: false; error: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'settings must be an object' }
  const { members: _members, remoteMembers: _remote, observers: _observers, serves, repos, profiles, observerDecides: savedObserverRule, assistantScope: savedScope, assistantEvents: savedEvents, goal: savedGoal, ...rest } = raw as Record<string, unknown>
  // Repositories are checked against the pool when the owner writes them; here only their shape, for whoever they name.
  const named = repos !== null && typeof repos === 'object' && !Array.isArray(repos) ? Object.keys(repos) : []
  const profiled = profiles !== null && typeof profiles === 'object' && !Array.isArray(profiles) ? Object.keys(profiles) : []
  const parsed = parseSettings({ ...rest, ...(repos === undefined ? {} : { repos }), ...(profiles === undefined ? {} : { profiles }) }, { ...DEFAULT_SETTINGS, members: [...named, ...profiled] })
  if (!parsed.ok) return parsed
  let served: TeamSettings['serves']
  if (serves !== undefined) {
    const sv = (serves ?? {}) as Record<string, unknown>
    if (!validUrl(sv.url) || !validKey(sv.key) || !Array.isArray(sv.members) || sv.members.some(m => typeof m !== 'string' || m === '')) return { ok: false, error: 'the stored served team is malformed' }
    served = { url: sv.url, key: sv.key, members: sv.members as string[], ...(typeof sv.team === 'string' && /^[^/\s]+\/canvas\/[^/\s]+@[0-9a-f]{8}$/.test(sv.team) ? { team: sv.team } : {}) }
  }
  // #888 D5 I4: the stored stamp is restored as it was; switched on without a valid one, it loads switched off (fail closed).
  let autoApprove = parsed.settings.autoApprove
  if (autoApprove !== undefined) {
    const stamp = ((rest as { autoApprove?: { armedAt?: unknown } }).autoApprove)?.armedAt
    const valid = typeof stamp === 'string' && Number.isFinite(Date.parse(stamp))
    const { armedAt: _ignored, ...plain } = autoApprove
    autoApprove = valid ? { ...plain, armedAt: stamp as string } : { ...plain, enabled: false }
  }
  const assistantScope = restoreAssistantScope(savedScope)
  const assistantEvents = restoreAssistantEvents(savedEvents)
  const goal = restoreTeamGoal(savedGoal)
  const rule = parseObserverDecisionRule(savedObserverRule)
  const stamp = savedObserverRule !== null && typeof savedObserverRule === 'object' ? (savedObserverRule as { armedAt?: unknown }).armedAt : undefined
  const observerDecides = typeof rule === 'object' && typeof stamp === 'string' && Number.isFinite(Date.parse(stamp)) ? { ...rule, armedAt: stamp } : undefined
  return { ok: true, settings: { ...parsed.settings, ...(autoApprove !== undefined ? { autoApprove } : {}), ...(observerDecides !== undefined ? { observerDecides } : {}), ...(assistantScope !== undefined ? { assistantScope } : {}), ...(assistantEvents !== undefined ? { assistantEvents } : {}), ...(goal !== undefined ? { goal } : {}), members: [], remoteMembers: [], observers: [], ...(served !== undefined ? { serves: served } : {}) } }
}

/**
 * The Policy version covers what decides authorization (upstream: the rules, the accept mode and each Source's part —
 * its allowed list and bot list). Source switches, the router and timing are configuration, not Policy.
 */
export function policyVersion(settings: TeamSettings): string {
  const canonical = JSON.stringify({
    mode: settings.acceptMode,
    allowed: { workbench: [...settings.allowed.workbench].sort(), a2a: [...settings.allowed.a2a].sort(), ...((settings.allowed.github?.length ?? 0) > 0 ? { github: [...settings.allowed.github].sort() } : {}) },
    bots: { a2a: [...settings.bots.a2a].sort() },
    rules: [...settings.rules].sort((a, b) => (a.name < b.name ? -1 : 1)).map(rule => [rule.name, rule.text, rule.enabled]),
  })
  return `a2a1:${createHash('sha256').update(canonical).digest('hex').slice(0, 12)}`
}

const allowedOn = (settings: TeamSettings, source: string, actor: string): boolean =>
  (source === 'workbench' || source === 'a2a' || source === 'github') && settings.allowed[source]?.includes(actor) === true
const botOn = (settings: TeamSettings, source: string, actor: string): boolean => (source === 'a2a' && settings.bots.a2a.includes(actor)) || (source === 'workbench' && actor === WORKBENCH_CLI)
const observerOn = (settings: TeamSettings, source: string, actor: string): boolean => {
  const session = source === 'workbench' ? observerOfActor(actor) : undefined
  // Pool membership, not the preset: a preset is known only while its session is loaded, and only the host builds this actor,
  // after checking the preset (requestForObserver). A session that left the team loses what it filed from here on.
  return session !== undefined && settings.members.includes(session)
}
const memberOn = (settings: TeamSettings, source: string, actor: string): boolean => {
  const member = source === 'workbench' ? memberOfActor(actor) : undefined
  // #717: as an observer's, pool membership only; the host checked the caller when it filed (requestForMember, remoteEvent).
  // A Pi seat signs only for itself and has no proposal in its vocabulary, so its ref never stands as a proposer.
  return member !== undefined && (settings.members.includes(member) || settings.remoteMembers.some(r => r.ref === member && r.platform !== 'pi'))
}
/**
 * What a settings change means to each open ticket, in upstream's PolicyEffect terms (the engine records it as the
 * ticket's `policy-changed` input and delivers it to its worker): a rule the ticket was accepted on that changed or no
 * longer applies, proactive work no longer accepted, or a requester no longer allowed to start work. Tickets nothing
 * happened to are left out. (Before this, the host told open tickets nothing — router acceptance follow-up.)
 * @param before - the settings in force when the tickets were accepted.
 * @param after - the settings just saved.
 * @param open - the team's open tickets.
 * @returns the effect per ticket id.
 */
export function policyEffects(before: TeamSettings, after: TeamSettings, open: readonly Pick<Ticket, 'id' | 'mandate'>[]): Map<string, PolicyEffect> {
  const effects = new Map<string, PolicyEffect>()
  for (const ticket of open) {
    const mandate = ticket.mandate
    if (mandate === undefined) continue
    const effect: { rules?: NonNullable<PolicyEffect['rules']>; proactive?: false; requesterAllowed?: false; requester?: PolicyEffect['requester'] } = {}
    const rules: NonNullable<PolicyEffect['rules']> = []
    for (const name of mandate.basis.rules ?? []) {
      const was = before.rules.find(rule => rule.name === name)
      const now = after.rules.find(rule => rule.name === name)
      if (was?.enabled === true && now?.enabled !== true) rules.push({ id: name, name, change: 'disabled' })
      else if (was !== undefined && now?.enabled === true && now.text !== was.text) rules.push({ id: name, name, change: 'changed', instruction: now.text })
    }
    if (rules.length > 0) effect.rules = rules
    if (mandate.strength === 'inferred' && before.acceptMode === 'auto' && after.acceptMode !== 'auto') effect.proactive = false
    const { source, id } = mandate.actor
    const allowedBefore = allowedOn(before, source, id) || botOn(before, source, id) || observerOn(before, source, id) || memberOn(before, source, id)
    if (allowedBefore && !allowedOn(after, source, id) && !botOn(after, source, id) && !observerOn(after, source, id) && !memberOn(after, source, id)) { effect.requesterAllowed = false; effect.requester = mandate.actor }
    if (Object.keys(effect).length > 0) effects.set(ticket.id, effect)
  }
  return effects
}

/** Whether an inferred candidate may be accepted on these matched rules: `auto`, at least one, every one enabled. */
const admits = (settings: TeamSettings, rules: readonly string[]): boolean => settings.acceptMode === 'auto' && rules.length > 0
  && rules.every(name => settings.rules.some(rule => rule.name === name && rule.enabled))

/**
 * Design M12: what the team's owner granted one message from a sender the bot list does not hold — its trigger was taken
 * from a `sender` decision card. Granted triggers pass the gate as explicit requests (authority `owner-once`). The host
 * answers for a split's part request by the request it copies (superagent-split S2, #1519).
 */
export interface SenderGrants { taken(triggerId: string): boolean }

export function teamPolicy(settings: TeamSettings, grants?: SenderGrants): Policy {
  return {
    version: policyVersion(settings),
    paused: settings.paused,
    evalTimeoutMs: settings.evalTimeoutMs,
    gate(trigger: Trigger, thread: Thread, _tickets: Ticket[]): GateResult {
      const mode = settings.acceptMode
      if (!trigger.human) {
        // An observer files a request of its own (design D15): the owner created it for this, so no accept mode or rule holds it back.
        if (observerOn(settings, trigger.source, trigger.actor.id)) return { admissible: true, strength: 'explicit', basis: { via: 'listed', addressed: 'direct', sender: trigger.actor.id, authority: 'observer' } }
        // #717: a member's proposal goes the same way. Explicit means only that the router weighs it: accepting, attaching or
        // ignoring it, and choosing who works it, stay the router's; it gives its proposer no ticket and no authority.
        if (memberOn(settings, trigger.source, trigger.actor.id)) return { admissible: true, strength: 'explicit', basis: { via: 'listed', addressed: 'direct', sender: trigger.actor.id, authority: 'member' } }
        // A bot on the Source's list that addresses the agent may make an inferred candidate; nothing else of a bot.
        // Design M12: the owner took this one message from an unlisted sender on its card: an explicit request, once.
        if (grants?.taken(trigger.id) === true) return { admissible: true, strength: 'explicit', basis: { via: 'listed', addressed: 'direct', sender: trigger.actor.id, authority: 'owner-once' } }
        if (!botOn(settings, trigger.source, trigger.actor.id)) return { admissible: false, reason: 'botNotListed' }
        if (trigger.addressed === undefined) return { admissible: false, reason: 'notAddressed' }
        if (mode === 'off') return { admissible: false, reason: 'acceptOff' }
        return { admissible: true, strength: 'inferred', basis: { via: 'bot', addressed: trigger.addressed, sender: trigger.actor.id, observation: { mode } } }
      }
      const allowed = allowedOn(settings, trigger.source, trigger.actor.id)
      if (allowed && trigger.addressed !== undefined) return { admissible: true, strength: 'explicit', basis: { via: 'addressed', addressed: trigger.addressed, sender: trigger.actor.id } }
      if (thread.subscriptions.length > 0) {
        if (allowed) return { admissible: true, strength: 'explicit', basis: { via: 'followup', sender: trigger.actor.id } }
        // An unlisted person's follow-up is inferred, which the accept mode `off` does not admit.
        if (mode !== 'off') return { admissible: true, strength: 'inferred', basis: { via: 'followup' } }
        return { admissible: false, reason: 'acceptOff' }
      }
      return { admissible: false, reason: allowed ? 'notAddressed' : 'notListed' }
    },
    revalidate(mandate: Mandate): boolean {
      const basis = mandate.basis
      // Upstream docs/002 "Revalidation before resume".
      // The owner's own decision on that one message (M12): nothing the settings change takes it back.
      if (basis.via === 'listed' && basis.authority === 'owner-once') return true
      if (basis.via === 'listed' && basis.authority === 'observer') return basis.sender !== undefined && observerOn(settings, mandate.actor.source, basis.sender)
      if (basis.via === 'listed' && basis.authority === 'member') return basis.sender !== undefined && memberOn(settings, mandate.actor.source, basis.sender)
      if (basis.via === 'bot') return basis.sender !== undefined && botOn(settings, mandate.actor.source, basis.sender) && admits(settings, basis.rules ?? [])
      if (mandate.strength === 'inferred') return admits(settings, basis.rules ?? [])
      if (basis.via === 'followup' && basis.sender === undefined) return true
      return basis.sender !== undefined && allowedOn(settings, mandate.actor.source, basis.sender)
    },
    admitsInferred: rules => admits(settings, rules),
  }
}

/** Which Sources listen: a Trigger of a Source that is off is stored as filtered. */
export function teamScope(settings: () => TeamSettings): SourceScope {
  return {
    scope: ({ source, meta }) => {
      // GitHub is not a Source of new work: its Triggers exist only for pull requests a ticket already follows.
      // Issues are a source of new work only while the owner has it on (design github-issues G1); pull request follow-ups always.
      if (source === 'github') return meta?.issue === true && settings().sources.github !== true ? { listened: false, reason: 'sourceOff' } : { listened: true, observed: false }
      if ((source !== 'workbench' && source !== 'a2a') || !settings().sources[source]) return { listened: false, reason: 'sourceOff' }
      // The A2A Source's own trust filter (a2a-watch): a host-verified proof and an operator link, no loop, no receipt.
      return source === 'a2a' ? a2aScope({ meta }) : { listened: true, observed: false }
    },
  }
}
