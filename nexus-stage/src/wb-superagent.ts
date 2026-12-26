/**
 * The 团队 tab (superagent design v4, PR-E): the team's work as a person sees it, from GET /__dsh_a2a/superagent.
 *
 * Page order follows upstream dsh-superagent's panel: what needs a person comes first, then the person's requests and
 * their threads, the tickets, the team, and the settings.
 *   待你处理  tickets waiting on a person (answer, review, blocked/failed, failed delivery) and the team's problems;
 *   提需求    the workbench Source: a request box, and each request's thread (messages, decisions, replies), with a
 *             follow-up box per thread;
 *   工单      every ticket by stage, with its mandate, assignee, latest report, and stop / retry;
 *   团队      the router, the member pool with each member's slot, remote members and the team this host serves, with the
 *             keys pinned for them, and the A2A address;
 *   设置      router, members, accept mode, the A2A Source, pause, and the rules, sender list, repositories, GitHub people
 *             and review address (a partial settings write; pins have their own actions).
 * Records are attacker-shaped data (requests and reports come from people and agents): textContent only.
 * Inputs (request, follow-ups, answers, the settings form) are built once and survive the poll.
 * @module nexus-stage/wb-superagent
 */
import type { RailTone } from './wb-rail'
import { buildTeamFields, type TeamRule } from './wb-superagent-settings'
import { createSenderRecovery, type RecoveryOutbound } from './request-recovery-panel'
import { createDecisionsGroup, type DecisionsDeps } from './wb-decisions'
import { createPairingsBanner, type PairingsDeps } from './wb-pairings'
import { createAssistantCallsGroup, type AssistantCallsDeps } from './wb-assistant-calls'
import { createAssistantScopeSection, type AssistantScopeDeps } from './wb-assistant-scope'
import { shortSessionId } from './short-session-id'
import { submitsWith } from './wb-names'

type Json = Record<string, unknown>

export interface SaTrigger { readonly id: string; readonly actor: { source: string; id: string }; readonly at: string; readonly text: string; readonly disposition: unknown }
export interface SaDecision { readonly id: string; readonly kind: string; readonly at: string; readonly ticketId?: string; readonly triggerIds?: readonly string[]; readonly reason?: ReadonlyArray<{ code?: string; text?: string; values?: Record<string, string> }> | string }
export interface SaReply { readonly message: { kind: string; text: string }; readonly status: string; readonly reason?: string }
export interface SaThread {
  readonly key: string; readonly ref: { source: string; id: string }; readonly createdAt: string; readonly lastAt: string | null
  readonly evaluating: { id: string; deadline: string } | null
  readonly triggers: readonly SaTrigger[]; readonly decisions: readonly SaDecision[]; readonly replies: readonly SaReply[]
}
export interface SaAssignment { readonly id: string; readonly state: string; readonly report?: { state: string; summary: string; at: string } }
export interface SaTicket {
  readonly id: string; readonly title: string; readonly createdAt: string; readonly updatedAt: string
  readonly mandate: { strength: string; scope: string; basis: { via: string }; actor: { source: string; id: string } }
  readonly channels: ReadonlyArray<{ source: string; thread: string }>
  readonly ended?: { at: string; outcome: string; reason?: string }
  readonly attention?: { question: string; readonly needsInput?: boolean }
  readonly follows?: ReadonlyArray<{ thread: string; closed?: { outcome: string } }>
  readonly delivery?: { error: string; at: string }
  readonly assignments: readonly SaAssignment[]
  readonly inputs: readonly unknown[]
  readonly stage: { stage: string; action?: string } | null
  /** #965: the scheduling priority, as the host orders its queue. */
  readonly priority?: 'normal' | 'priority'
}
export interface SaSettings {
  /** Design v5: the canvas team that is the team (absent until the owner binds one). */
  readonly canvas?: string
  readonly router?: string; readonly members: readonly string[]; readonly acceptMode: string; readonly paused: boolean
  readonly sources: { workbench: boolean; a2a: boolean }
  readonly remoteMembers: ReadonlyArray<{ ref: string; key: string; url: string }>
  /** The repository each member works in (owner/name), by member; absent on hosts before it. */
  readonly repos?: Readonly<Record<string, string>>
  /** Which model each role's sessions run (owner 2026-11-10); unset leaves a session's own choice alone. */
  readonly models?: { readonly router?: { provider: string; model: string; reasoningEffort?: string }; readonly member?: { provider: string; model: string; reasoningEffort?: string } }
  /** The owner's prompt supplements (owner 2026-11-10, 对照上游): communication and delivery; empty is the default. */
  readonly prompts?: { readonly communication?: string; readonly delivery?: string }
  readonly rules?: readonly TeamRule[]
  readonly profiles?: Readonly<Record<string, { readonly role?: string; readonly rules: readonly TeamRule[] }>>
  readonly observers?: readonly string[]
  readonly dispatch?: string
  readonly bots?: { readonly a2a?: readonly string[] }
  readonly allowed?: { readonly github?: readonly string[] }
  readonly reviewer?: string
  readonly serves?: { url: string; key: string; members: readonly string[]; team?: string }
}
/** One team on this instance (`GET /__dsh_a2a/superagent/teams`); id '' is the primary team. */
/** `waiting`: tickets waiting on a person in that team (filled for the teams not shown, so the picker says where to look). */
export interface SaTeamRow { readonly id: string; readonly canvas?: string; readonly waiting?: number }

/** A problem the host found (design reliability R6). */
export interface SaHealth { readonly code: string; readonly session?: string; readonly ticketId?: string; readonly title?: string; readonly minutes?: number; readonly reason?: string; readonly repo?: string; readonly count?: number; readonly text?: string }

export interface SaDeliverable {
  readonly deliverableId: string; readonly displayId: string; readonly ticketIds: readonly string[]
  readonly result: string; readonly to: string; readonly rework: number; readonly window: { start: string; end: string }
  readonly ownerScore?: number; readonly disposition?: 'skip'; readonly ownerReason?: string; readonly scoredAt?: string; readonly skippedAt?: string; readonly skippedBy?: string
}
export interface SaState {
  readonly deliverables?: readonly SaDeliverable[]
  readonly deliverablesReady?: boolean
  readonly deliverableConflicts?: readonly { deliverableId: string; code: string }[]
  readonly health?: readonly SaHealth[]
  readonly settings: SaSettings; readonly policyVersion: string
  /** This instance's teams, and which one this state is, added by the poll. */
  readonly teams?: readonly SaTeamRow[]
  readonly selectedTeam?: string
  /** Proposals waiting for the owner and each rule set's last change, by scope (`team`, `dispatch`, `member:<id>`). */
  readonly ruleChanges?: {
    readonly pending: Readonly<Record<string, { readonly at: string; readonly by: string; readonly reason: string; readonly value: unknown }>>
    readonly last: Readonly<Record<string, { readonly at: string; readonly by: string; readonly reason?: string; readonly message?: string }>>
  }
  /** Design v5: why the bound canvas cannot run as the team, and the canvas teams this host owns (to bind one). */
  readonly canvasProblem?: string
  readonly pullRequestProblem?: string
  readonly reviews?: ReadonlyArray<{ ticketId: string; head: string; verdict?: { pass: boolean } }>
  /** Transport attempts are separate from the ticket's member assignment. */
  readonly outbound?: ReadonlyArray<Omit<RecoveryOutbound, 'task'> & { task?: string; error?: string; approval?: unknown; attempts?: ReadonlyArray<{ task: string; delivery: string; error?: string }> }>
  /** v5 acceptance F4: why a session this host serves another team with cannot take work (wrong preset). */
  readonly servesProblem?: string
  /** #902 S4: the observer's casts — the switches, members turned off, what waits and the armed releases (no card text). */
  readonly casts?: SaCasts
  readonly canvases?: readonly string[]
  readonly a2a: { enabled: boolean; address: string | null; health: Record<string, { state: string; detail?: string }> }
  readonly executor: { bindings: ReadonlyArray<{ member: string; ticketId: string; at: string }>; queued?: ReadonlyArray<{ ticketId: string; designated?: string }> }
  readonly error?: string
  readonly threads: readonly SaThread[]; readonly tickets: readonly SaTicket[]
  /** The team's recent settings saves (the 设置 view shows them): who, when, which fields changed. */
  readonly settingsHistory?: ReadonlyArray<{ id: string; at: string; by: string; changes: ReadonlyArray<{ field: string; from: string; to: string }> }>
}
/** #902 S4: the 待投卡 group's data. */
export interface SaCasts {
  readonly on: boolean; readonly draft: boolean; readonly triggerRouter: boolean; readonly off: readonly string[]
  readonly available?: boolean
  readonly waiting?: ReadonlyArray<{ id: string; session_id: string; name?: string; reason?: string; basis?: string | null; at?: string; mode?: string; requested?: string | null; legacy?: boolean }>
  readonly releases?: ReadonlyArray<{ id: string; session_id: string; template_id: string; reason?: string; basis?: string; when: string; then: string; expiresAt: string }>
}

const CAST_MODE: Readonly<Record<string, string>> = { insert: '插入（下一步）', queue: '排队（下一轮开头）', trigger: '触发（空闲时立即开一轮）' }

/** #913 review 2: what turning a member's casting off withdrew, as the host answered. */
export interface CastOffReceipt { readonly withdrawn: number; readonly notWithdrawn: readonly string[]; readonly releasesWithdrawn: number; readonly releasesSaved: boolean }

/** Whether turning casting off left something not withdrawn. */
export function castOffFailed(r: CastOffReceipt | undefined): boolean { return r !== undefined && (r.notWithdrawn.length > 0 || !r.releasesSaved) }

/** The owner's line after turning a member's casting off: saved, what was withdrawn, and what was not. */
export function castOffText(name: string, r: CastOffReceipt | undefined): string {
  if (r === undefined) return `${name}：已停用投卡`
  const parts = [`${name}：已停用投卡`, `撤回排着的卡 ${String(r.withdrawn)} 张、挂着的释放 ${String(r.releasesWithdrawn)} 张`]
  if (r.notWithdrawn.length > 0) parts.push(`没撤回 ${String(r.notWithdrawn.length)} 张（已交给会话但未确认、或插件拒绝）：${r.notWithdrawn.join('、')}`)
  if (!r.releasesSaved) parts.push('挂着的释放的撤回没写进磁盘，到期时会按停用失败')
  return parts.join('；')
}

/** #902 S4: a release condition in the owner's words. */
export function releaseWhenText(when: string, ticketTitle: (id: string) => string = id => id.slice(0, 8)): string {
  if (when.startsWith('idle:')) return `空闲满 ${when.slice(5)} 分钟`
  if (when.startsWith('at:')) return `到 ${new Date(when.slice(3)).toLocaleString()}`
  const m = /^ticket:(\S+) (\S+)$/.exec(when)
  if (m !== null) return `工单「${ticketTitle(m[1]!)}」进入 ${m[2]!}`
  return when
}

/** A local session the pickers offer (the workbench's /state rows). */
export interface SaSession { readonly id: string; readonly name?: string; readonly joined?: boolean; readonly live?: boolean }

export interface SuperagentPaneDeps {
  /** POST /__dsh_a2a/superagent. */
  act(body: Json): Promise<Json>
  /** Same-origin owner POST to the delivery ledger route. */
  scoreDeliverable?(body: Json): Promise<Json>
  /** Re-read the state after a write (the next poll otherwise). */
  refresh(): void
  /** The team page's 搜索: GET the current team's records for a query (empty query: no results). */
  search?(query: string): Promise<Json>
  /** The models DSH offers (the settings' pickers); absent or failed: the pickers take free text. */
  models?(): Promise<Json>
  /** Show another team on this instance. */
  selectTeam?(id: string): void
  /** Bind another canvas team as a new team on this instance. */
  addTeam?(canvas: string, router: string): Promise<Json>
  /** T8: the decision cards (GET / POST /__dsh_a2a/superagent/decisions); absent, the 等你拍板 group is not shown. */
  decisions?: DecisionsDeps
  /** #931 R2c: the team's `a2a_user` calls (the 团队 view's 助理调用); absent: the group is left out. */
  assistantCalls?: AssistantCallsDeps
  /** #931 5f: the owner's assistant scope (the 设置 view; shown to the owner's browser only); absent: the section is left out. */
  assistantScope?: Pick<AssistantScopeDeps, 'read' | 'confirm'>
  /** #933: terminal pairings the owner allows or refuses. */
  pairings?: PairingsDeps
}

export type SaView = 'person' | 'request' | 'tickets' | 'team' | 'settings'
const VIEWS: ReadonlyArray<{ key: SaView; label: string }> = [
  { key: 'person', label: '待你处理' }, { key: 'request', label: '提需求' }, { key: 'tickets', label: '工单' },
  { key: 'team', label: '团队' }, { key: 'settings', label: '设置' },
]

const VIEW_KEY = 'dsh-a2a.superagent.view'

const PERSON_ACTION: Readonly<Record<string, string>> = { answer: '待你回答', review: '待你查看结果', blocked: '受阻', failed: '失败', delivery: '投递失败' }

/** One line for a ticket's stage, as a person reads it. */
export function stageLabel(ticket: SaTicket): string {
  if (ticket.ended !== undefined) return `已结束 · ${ticket.ended.outcome}`
  const s = ticket.stage
  if (s === null) return '已结束'
  if (s.stage === 'person') return PERSON_ACTION[s.action ?? ''] ?? '待你处理'
  if (s.stage === 'working') return s.action === 'queued' ? '排队等成员' : '进行中'
  if (s.stage === 'idle') return '等待中'
  return s.stage
}

export interface SaProblem { readonly text: string; readonly tone: 'danger' | 'warn' }

/** No superagent team on this host: neither a canvas nor a router is set. That is a choice, not a problem. */
const noTeam = (state: SaState): boolean => state.settings.canvas === undefined && state.settings.router === undefined

/** The team's problems a person must fix (upstream overview "problems"). */
export function problemsOf(state: SaState, now: number): SaProblem[] {
  const out: SaProblem[] = []
  const unset = noTeam(state)
  if (state.error !== undefined) out.push({ tone: 'danger', text: `团队记录读不出来，写入已停止：${state.error}` })
  if (unset) { /* nothing is missing */ } else if (state.settings.canvas === undefined) out.push({ tone: 'danger', text: '团队还没有绑定画布团队：先在画布上建队（总工 + 成员），再到「设置」里绑定' })
  else if (state.canvasProblem !== undefined) out.push({ tone: 'danger', text: `画布团队「${state.settings.canvas}」不能作为团队运行：${state.canvasProblem}` })
  if (state.servesProblem !== undefined) out.push({ tone: 'danger', text: `本机为别的团队服务的会话不能接活：${state.servesProblem}` })
  if (!unset && state.settings.router === undefined) out.push({ tone: 'danger', text: '还没有指定总工：需求会停在候选里，没人决定（到「设置」里选）' })
  if (!unset && state.settings.members.length === 0 && state.settings.remoteMembers.length === 0) out.push({ tone: 'warn', text: '成员池是空的：在画布团队里加成员，接下的工单才有人做' })
  if (state.settings.paused) out.push({ tone: 'warn', text: '执行已暂停：新工单不会派给成员' })
  // A queued group that waiting cannot clear (its member left, no member has its repository) is danger; the rest are warn.
  for (const problem of state.health ?? []) out.push({ tone: problem.code === 'ticket-quiet' || (problem.code === 'tickets-queued' && problem.reason !== 'member-absent' && problem.reason !== 'no-repo-member') ? 'warn' : 'danger', text: problem.text ?? problem.code })
  if (state.pullRequestProblem !== undefined) out.push({ tone: 'warn', text: `读取 PR 状态失败，稍后重试：${state.pullRequestProblem}` })
  for (const [entry, health] of Object.entries(state.a2a.health)) if (health.state === 'error') out.push({ tone: 'danger', text: `A2A Source（${entry}）出错：${health.detail ?? ''}` })
  for (const thread of state.threads) {
    if (thread.evaluating !== null && Date.parse(thread.evaluating.deadline) < now) out.push({ tone: 'warn', text: `「${firstText(thread)}」等总工决定已超时` })
    for (const reply of thread.replies) if (reply.status === 'dropped') out.push({ tone: 'warn', text: `回复没能送达：${reply.reason ?? reply.message.text}` })
  }
  return out
}

const DRAFTS_KEY = 'dsh-a2a.superagent.drafts'
/** How many unsent drafts are kept; the oldest go first. */
const DRAFTS_MAX = 40

function readDrafts(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(DRAFTS_KEY) ?? '{}')
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === 'string')) : {}
  } catch { return {} }
}

function storeDraft(key: string, text: string): void {
  try {
    const all = readDrafts()
    delete all[key]
    if (text.trim() !== '') all[key] = text.slice(0, 8000)
    const keys = Object.keys(all)
    for (const old of keys.slice(0, Math.max(0, keys.length - DRAFTS_MAX))) delete all[old]
    window.localStorage.setItem(DRAFTS_KEY, JSON.stringify(all))
  } catch { /* per-viewer convenience only */ }
}

function keepDraft(box: HTMLTextAreaElement): void { if (box.dataset.draft !== undefined) storeDraft(box.dataset.draft, box.value) }
function clearDraft(box: HTMLTextAreaElement): void { box.value = ''; keepDraft(box) }

/** Open tickets waiting on a person, oldest change first. */
export function personTickets(state: SaState): SaTicket[] {
  return state.tickets.filter(t => t.ended === undefined && t.stage?.stage === 'person').sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
}

/** The workbench thread a person answers a ticket on, if the ticket came from one. */
export function workbenchThreadOf(ticket: SaTicket): string | undefined {
  return ticket.channels.find(c => c.source === 'workbench')?.thread
}

function firstText(thread: SaThread): string {
  const text = thread.triggers[0]?.text ?? thread.ref.id
  return text.length > 40 ? `${text.slice(0, 40)}…` : text
}

function latestReport(ticket: SaTicket): { state: string; summary: string } | undefined {
  for (let i = ticket.assignments.length - 1; i >= 0; i--) { const r = ticket.assignments[i]!.report; if (r !== undefined) return r }
  return undefined
}

/** A proposal's text for reading: a rule list by its names and text, anything else as it is. */
function describeRuleValue(value: unknown): string {
  const rules = (list: unknown): string => Array.isArray(list) ? list.map(rule => { const r = rule as TeamRule; return `${r.name}：${r.text}` }).join('；') : ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return rules(value)
  const profile = (value ?? {}) as { role?: string; rules?: unknown }
  return [profile.role, rules(profile.rules)].filter(part => part !== undefined && part !== '').join(' · ')
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className !== undefined) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function kv(parent: HTMLElement, k: string, v: string): void {
  const row = el('div', 'wb-kv')
  row.append(el('span', 'wb-kv-k', k), el('span', 'wb-kv-v', v))
  parent.appendChild(row)
}

function fingerprint(key: string): string { return key.length > 16 ? `${key.slice(0, 12)}…` : key }

function ago(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
  if (!Number.isFinite(s)) return iso
  if (s < 90) return `${s}s 前`
  const m = Math.round(s / 60)
  if (m < 90) return `${m}m 前`
  const h = Math.round(m / 60)
  return h < 48 ? `${h}h 前` : `${Math.round(h / 24)}d 前`
}

export interface SuperagentPane {
  readonly root: HTMLElement
  /** Outer workbench navigation invalidates recovery readiness without cancelling server work. */
  setRecoveryVisible(visible: boolean): void
  /** Feed one poll: the team's state (null when the host runs no superagent) and the local sessions. */
  update(state: SaState | null, sessions: readonly SaSession[], now: number): { badge: string; tone?: RailTone }
  select(view: SaView): void
  /** T8 deep link: open 待你处理 at this decision card. */
  focusDecision(cardId: string): void
  /** Open 待你处理 at this terminal pairing. */
  focusPairing(id: string): void
}

export { shortSessionId }

export function createSuperagentPane(deps: SuperagentPaneDeps): SuperagentPane {
  const root = el('section', 'wb-pane wb-sa')
  const nav = el('div', 'wb-filters wb-sa-nav')
  nav.setAttribute('role', 'tablist')
  nav.setAttribute('aria-label', '团队视图')
  const body = el('div', 'wb-sa-body')
  const note = el('div', 'wb-sa-note')
  note.setAttribute('role', 'status')
  // On the stage (data mode) the panes stack: the heading says whose this is.
  const teamBar = el('div', 'wb-sa-teambar')
  const teamSelect = el('select', 'wb-sa-select')
  teamSelect.setAttribute('aria-label', '当前团队')
  // Blurred at once: a select that keeps focus counts as typing, and would hold back the new team's view.
  teamSelect.addEventListener('change', () => {
    // Unsaved edits belong to the team they were made for: a save after the switch would write them to the other one.
    if (settingsDirty && typeof window.confirm === 'function' && !window.confirm('设置里还有没保存的修改，切换团队会丢弃它们。继续吗？')) { teamSelect.value = last?.selectedTeam ?? ''; return }
    switchTeam(teamSelect.value)
    teamSelect.blur()
  })
  const addTeamToggle = el('button', 'wb-btn', '新增团队')
  addTeamToggle.type = 'button'
  addTeamToggle.setAttribute('aria-expanded', 'false')
  const addTeamBox = el('div', 'wb-sa-addteam')
  addTeamBox.hidden = true
  teamBar.append(teamSelect, addTeamToggle)
  // The team page's 搜索 (upstream's search): this team's requests, threads and tickets; clicking a result shows it.
  const searchBox = el('input', 'wb-search wb-sa-search')
  searchBox.type = 'search'
  searchBox.setAttribute('aria-label', '搜索本团队')
  searchBox.setAttribute('role', 'combobox')
  searchBox.setAttribute('aria-autocomplete', 'list')
  searchBox.setAttribute('aria-controls', 'wb-sa-drop')
  searchBox.setAttribute('aria-expanded', 'false')
  searchBox.placeholder = '搜索：文字 / 工单或需求 id / 线程 / #数字'
  const searchDrop = el('div', 'wb-sa-drop')
  searchDrop.id = 'wb-sa-drop'
  searchDrop.setAttribute('role', 'listbox')
  searchDrop.setAttribute('aria-label', '本团队搜索结果')
  searchDrop.hidden = true
  let searchTimer: ReturnType<typeof setTimeout> | undefined
  let asking = 0 // the search whose answer is still wanted: neither typed over nor left
  const closeSearch = (): void => { asking++; clearTimeout(searchTimer); searchDrop.hidden = true; searchBox.setAttribute('aria-expanded', 'false') }
  const runSearch = (query: string): void => {
    clearTimeout(searchTimer)
    if (deps.search === undefined || query.trim().length < 2) { closeSearch(); return }
    const mine = ++asking
    searchTimer = setTimeout(() => {
      void deps.search?.(query).then(out => {
        if (mine !== asking || !root.contains(searchBox)) return
        const rows = Array.isArray(out.results) ? out.results as ReadonlyArray<Record<string, unknown>> : []
        searchDrop.replaceChildren()
        if (rows.length === 0) searchDrop.appendChild(el('div', 'wb-sa-hint', '没有匹配的结果'))
        for (const row of rows.slice(0, 20)) {
          const kind = String(row.kind)
          const line = el('button', 'wb-sa-hit')
          line.type = 'button'
          line.setAttribute('role', 'option')
          line.append(el('span', 'wb-sa-hit-kind', kind === 'ticket' ? '工单' : kind === 'request' ? '需求' : '消息'), el('span', 'wb-sa-hit-text', String(row.title ?? '')))
          line.addEventListener('mousedown', ev => { ev.preventDefault() })
          line.addEventListener('click', () => { closeSearch(); searchBox.value = ''; locate(kind, row) })
          searchDrop.appendChild(line)
        }
        searchDrop.hidden = false
        searchBox.setAttribute('aria-expanded', 'true')
      }).catch(() => { if (mine === asking) closeSearch() })
    }, 300)
  }
  searchBox.addEventListener('input', () => { runSearch(searchBox.value) })
  const searchWrap = el('div', 'wb-sa-searchwrap')
  searchWrap.append(searchBox, searchDrop)
  searchWrap.addEventListener('keydown', ev => {
    if ((ev.key === 'ArrowDown' || ev.key === 'ArrowUp') && !searchDrop.hidden) {
      const stops: HTMLElement[] = [searchBox, ...Array.from(searchDrop.querySelectorAll<HTMLElement>('.wb-sa-hit'))]
      ev.preventDefault()
      stops.at((stops.indexOf(document.activeElement as HTMLElement) + (ev.key === 'ArrowDown' ? 1 : -1)) % stops.length)!.focus()
      return
    }
    if (ev.key !== 'Escape') return
    ev.preventDefault()
    ev.stopPropagation()
    searchBox.focus()
    closeSearch()
    searchBox.value = ''
  })
  // The results shut once neither the box nor one of them has the focus.
  searchWrap.addEventListener('focusout', ev => { if (!(ev.relatedTarget instanceof Node && searchWrap.contains(ev.relatedTarget))) closeSearch() })
  root.append(el('div', 'wb-pane-head', 'superagent 团队'), teamBar, addTeamBox, searchWrap, nav, note, body)
  // T8: built once, re-parented into 待你处理 on each render, so a pick or words being written survive the poll.
  const decisionsGroup = deps.decisions === undefined ? undefined : createDecisionsGroup(deps.decisions)
  const pairingsBanner = deps.pairings === undefined ? undefined : createPairingsBanner(deps.pairings)
  const callsGroup = deps.assistantCalls === undefined ? undefined : createAssistantCallsGroup(deps.assistantCalls, { ago: iso => ago(iso, now), seat: id => sessionName(id) })
  const scopeSection = deps.assistantScope === undefined ? undefined : createAssistantScopeSection({
    read: () => deps.assistantScope!.read(),
    ...(deps.assistantScope.confirm !== undefined ? { confirm: text => deps.assistantScope!.confirm!(text) } : {}),
    // The state is read again too, so the settings history on this view shows the change.
    save: async scope => { const out = await deps.act({ action: 'settings', settings: { assistantScope: scope } }); deps.refresh(); return out },
  })

  // The sub-tab is a per-viewer convenience kept across reloads (every access guarded).
  let view: SaView = (() => {
    try { const v = window.localStorage.getItem(VIEW_KEY); return VIEWS.some(d => d.key === v) ? v as SaView : 'person' } catch { return 'person' }
  })()
  // undefined until the first poll answers; null once it says this host runs no team.
  let last: SaState | null | undefined = undefined
  let sessions: readonly SaSession[] = []
  let now = Date.now()
  /** What the view was last built from, and when: an unchanged poll leaves the view (and its buttons) alone. */
  let builtFrom = ''
  let builtAt = 0
  /** A press in progress inside the pane: a rebuild between pointerdown and click would swallow the click. */
  let pressing = false
  let teamOptions = ''
  /** The team just asked for: until its state arrives the old one's view is gone, so nothing can be written from it. */
  let pendingTeam: string | undefined
  let scoreTeamGeneration = 0, scoreRenderGeneration = 0
  const scorePending = new Map<string, object>()
  const scoreKey = (team: string, id: string): string => JSON.stringify([team, id])
  const syncScoreLocks = (): void => {
    for (const group of Array.from(body.querySelectorAll<HTMLElement>('[data-score-key]'))) {
      const busy = scorePending.has(group.dataset.scoreKey!)
      for (const control of Array.from(group.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input,button'))) control.disabled = busy
    }
  }
  function switchTeam(id: string): void {
    scoreTeamGeneration++
    for (const form of recoveryForms.values()) form.invalidate()
    recoveryForms.clear()
    pendingTeam = id
    settingsDirty = false
    settingsForm = undefined
    body.replaceChildren()
    deps.selectTeam?.(id)
  }
  /** The team picker: rebuilt only when the list changes, and left alone while it is open. */
  function syncTeams(state: SaState | null): void {
    teamBar.hidden = state === null || deps.selectTeam === undefined
    if (state === null) return
    const teams = state.teams ?? []
    const key = JSON.stringify(teams)
    if (key !== teamOptions && document.activeElement !== teamSelect) {
      teamOptions = key
      teamSelect.replaceChildren(...teams.map(team => new Option(`${team.canvas ?? '（未绑定）'}${(team.waiting ?? 0) > 0 ? `（${team.waiting} 待你处理）` : ''}`, team.id)))
    }
    if (document.activeElement !== teamSelect) teamSelect.value = state.selectedTeam ?? ''
  }
  function openAddTeam(): void {
    const taken = new Set((last?.teams ?? []).flatMap(team => team.canvas !== undefined ? [team.canvas] : []))
    const canvas = el('select', 'wb-sa-select')
    canvas.setAttribute('aria-label', '新团队的画布')
    canvas.appendChild(new Option('选择画布团队', ''))
    for (const name of last?.canvases ?? []) if (!taken.has(name)) canvas.appendChild(new Option(name, name))
    const router = el('select', 'wb-sa-select')
    router.setAttribute('aria-label', '新团队的总工')
    router.appendChild(new Option('选择总工', ''))
    for (const row of sessions) if (row.joined === true) router.appendChild(new Option((row.name ?? row.id) + unloaded(row), row.id))
    const confirm = el('button', 'wb-btn wb-btn-primary', '添加')
    confirm.type = 'button'
    confirm.addEventListener('click', () => {
      if (confirm.getAttribute('aria-busy') === 'true') return
      const empty = [canvas, router].find(choice => choice.value === '')
      if (empty !== undefined) { say('先选画布团队和总工', 'danger'); empty.focus(); return }
      confirm.setAttribute('aria-busy', 'true')
      void deps.addTeam!(canvas.value, router.value).catch((error: unknown): Json => ({ error: String(error) })).then((out) => {
        confirm.removeAttribute('aria-busy')
        if (out.ok !== true) { say(`没有添加成功：${String(out.error ?? '未知原因')}`, 'danger'); return }
        shutAddTeam()
        say(`已新增团队 ${canvas.value}`)
        switchTeam(String(out.id ?? ''))
      })
    })
    addTeamBox.replaceChildren(canvas, router, confirm, el('div', 'wb-sa-hint', '先在画布上建队。总工用 superagent-router 预设，且必须在这个画布里。'))
    addTeamBox.hidden = false
    addTeamToggle.setAttribute('aria-expanded', 'true')
    canvas.focus()
  }
  function shutAddTeam(): void {
    if (addTeamBox.contains(document.activeElement)) addTeamToggle.focus()
    addTeamBox.hidden = true
    addTeamToggle.setAttribute('aria-expanded', 'false')
  }
  addTeamToggle.addEventListener('click', () => { if (addTeamBox.hidden) openAddTeam(); else shutAddTeam() })
  addTeamBox.addEventListener('keydown', ev => { if (ev.key === 'Escape') { ev.preventDefault(); shutAddTeam() } })

  const navButtons = new Map<SaView, HTMLButtonElement>()
  for (const def of VIEWS) {
    const b = el('button', 'wb-filter', def.label)
    b.type = 'button'
    b.setAttribute('role', 'tab')
    b.dataset.view = def.key
    b.addEventListener('click', () => { select(def.key) })
    navButtons.set(def.key, b)
    nav.appendChild(b)
  }
  nav.addEventListener('keydown', ev => {
    const keys = VIEWS.map(v => v.key)
    const at = keys.indexOf(view)
    let next: SaView | undefined
    if (ev.key === 'ArrowRight') next = keys[(at + 1) % keys.length]
    else if (ev.key === 'ArrowLeft') next = keys[(at - 1 + keys.length) % keys.length]
    else if (ev.key === 'Home') next = keys[0]
    else if (ev.key === 'End') next = keys[keys.length - 1]
    if (next === undefined) return
    ev.preventDefault()
    select(next)
    navButtons.get(next)?.focus()
  })

  // Inputs that survive the poll.
  const requestBox = el('textarea', 'wb-sa-input')
  requestBox.rows = 3
  requestBox.placeholder = '向团队提一个需求：说清楚要什么、范围多大（Ctrl/⌘ + Enter 提交）'
  requestBox.setAttribute('aria-label', '需求内容')
  const submitRequest = (): void => { sendText(requestBox, '需求', { action: 'request' }, '需求已提交，等总工决定') }
  const requestSend = el('button', 'wb-btn wb-btn-primary', '提交需求')
  requestSend.type = 'button'
  requestSend.addEventListener('click', submitRequest)
  submitsWith(requestBox, submitRequest)
  requestBox.addEventListener('input', () => { keepDraft(requestBox) })
  /** Follow-up / answer drafts by team and thread; their text also outlives a reload (per-viewer, in localStorage). */
  const drafts = new Map<string, HTMLTextAreaElement>()
  const draftKey = (thread: string): string => `${last?.selectedTeam ?? ''}|${thread}`
  const draftFor = (thread: string, label: string, placeholder: string, submit: () => void): HTMLTextAreaElement => {
    const key = draftKey(thread)
    let box = drafts.get(key)
    if (box === undefined) {
      box = el('textarea', 'wb-sa-input')
      box.rows = 2
      box.dataset.draft = key
      box.value = readDrafts()[key] ?? ''
      const b = box
      box.addEventListener('input', () => { keepDraft(b) })
      drafts.set(key, box)
    }
    box.placeholder = placeholder
    box.setAttribute('aria-label', label)
    submitsWith(box, submit)
    return box
  }
  /** The settings as they stand on the page, of which team they are, and whether something in them is not saved. */
  let settingsForm: HTMLElement | undefined
  let settingsTeam = '', settingsDirty = false

  function say(text: string, tone?: 'danger'): void {
    note.textContent = text
    note.classList.toggle('is-danger', tone === 'danger')
  }

  const onTheWay = new Set<string>()
  /** One request. The same one again while it is on its way (a key held down, a second click) is not sent. */
  async function send(body: Json, done?: () => void, okText = '已提交'): Promise<boolean> {
    const same = JSON.stringify([last?.selectedTeam, body])
    if (onTheWay.has(same)) return false
    onTheWay.add(same)
    say('正在提交…')
    try {
      const result = await deps.act(body)
      if (result.ok === true) { done?.(); say(okText); deps.refresh(); return true }
      say(`没有成功：${String(result.error ?? result.code ?? '未知原因')}`, 'danger')
    } catch (error) { say(`没有成功：${String(error)}`, 'danger') } finally { onTheWay.delete(same) }
    return false
  }

  /** What is written in a box, sent; the box is empty then. With nothing written it is asked for. */
  function sendText(box: HTMLTextAreaElement, what: string, body: Json, okText: string): void {
    if (box.value.trim() !== '') { void send({ ...body, text: box.value }, () => { clearDraft(box) }, okText); return }
    say(`先写${what}`, 'danger')
    box.focus()
  }

  /** A router picker lists a joined session that is not loaded too: it can be picked, and is told apart. */
  const unloaded = (row: SaSession): string => row.live === false ? '（未载入）' : ''
  function sessionName(id: string): string {
    const row = sessions.find(s => s.id === id)
    return row?.name !== undefined && row.name !== '' ? `${row.name}（${shortSessionId(id)}）` : id
  }

  const recoveryForms = new Map<string, ReturnType<typeof createSenderRecovery>>()
  let recoveryVisible = true
  function setRecoveryVisible(visible: boolean): void {
    if (visible === recoveryVisible) return
    recoveryVisible = visible
    for (const form of recoveryForms.values()) form.invalidate()
    recoveryForms.clear(); builtFrom = ''
    if (visible) render()
  }

  /** #965: 优先 and 指定席位, read-only; the same on a ticket card and in the team's queue. */
  function scheduling(ticket: SaTicket, card: HTMLElement, head: HTMLElement, before: Node | null = null): void {
    if (ticket.ended !== undefined) return
    if (ticket.priority === 'priority') head.insertBefore(el('span', 'wb-sa-badge is-priority', '优先'), before)
    const seat = last?.executor.queued?.find(q => q.ticketId === ticket.id)?.designated
    if (seat !== undefined) kv(card, '指定席位', sessionName(seat))
  }

  function ticketCard(ticket: SaTicket, opts: { answer?: boolean } = {}): HTMLElement {
    const person = ticket.stage?.stage === 'person'
    const card = el('div', `wb-led-card wb-sa-ticket${person ? ' is-warn' : ''}${ticket.ended !== undefined ? ' is-muted' : ''}`)
    card.dataset.ticket = ticket.id
    const head = el('div', 'wb-sa-ticket-head')
    const stage = el('span', 'wb-sa-stage', stageLabel(ticket))
    head.append(el('strong', 'wb-sa-title', ticket.title), stage)
    card.appendChild(head)
    scheduling(ticket, card, head, stage)
    kv(card, '范围', ticket.mandate.scope)
    const { source, id: actorId } = ticket.mandate.actor
    // #717: a plain member's proposal (`member:<session or ref>`) is shown as such, never as the owner's request.
    kv(card, '授权', source === 'workbench' && actorId.startsWith('observer:') ? `观察者开单 · ${sessionName(actorId.slice('observer:'.length))}`
      : source === 'workbench' && actorId.startsWith('member:') ? `成员提议 · ${sessionName(actorId.slice('member:'.length))}`
      : `${ticket.mandate.strength === 'explicit' ? '明确请求' : '推断'} · ${source}:${actorId}`)
    const binding = last?.executor.bindings.find(b => b.ticketId === ticket.id)
    if (binding !== undefined) kv(card, '成员', sessionName(binding.member))
    for (const f of ticket.follows ?? []) if (f.thread.startsWith('github:')) kv(card, 'PR', `${f.thread.slice(7)}${f.closed !== undefined ? ` · ${f.closed.outcome === 'merged' ? '已合并' : '已关闭'}` : ' · 等待合并'}`)
    for (const r of last?.reviews ?? []) if (r.ticketId === ticket.id) kv(card, '评审', `${r.head.slice(0, 7)} · ${r.verdict === undefined ? '等待评审' : r.verdict.pass ? 'PASS' : '未通过'}`)
    if (ticket.attention !== undefined) kv(card, '问题', ticket.attention.question)
    if (ticket.delivery !== undefined) kv(card, '投递', ticket.delivery.error)
    const report = latestReport(ticket)
    if (report !== undefined) kv(card, '报告', `${REPORT[report.state] ?? report.state} · ${report.summary}`)
    for (const conflict of last?.deliverableConflicts ?? []) if (conflict.deliverableId === ticket.id) kv(card, '交付冲突', '多份声明不一致，等待最终整合声明；未公开交付或评分')
    for (const row of last?.deliverables ?? []) if (row.ticketIds.includes(ticket.id)) {
      const skipped = row.disposition === 'skip'
      kv(card, '交付', row.displayId + ' · ' + row.result + ' → ' + row.to)
      kv(card, '属主评分', skipped
        ? '不评' + (row.ownerReason ? ' · ' + row.ownerReason : '')
        : row.ownerScore === undefined
          ? '未评分'
          : String(row.ownerScore) + '/5' + (row.scoredAt && row.scoredAt < row.window.end ? ' · 退改后待重评' : ''))
      if (deps.scoreDeliverable && last?.deliverablesReady !== false) {
        const controls = el('div', 'wb-sa-actions'), reason = el('input', 'wb-sa-input wb-input'), note = el('span', 'wb-sa-hint')
        const teamId = last?.selectedTeam ?? '', key = scoreKey(teamId, row.deliverableId), generation = scoreRenderGeneration, teamGeneration = scoreTeamGeneration
        controls.dataset.scoreKey = key
        reason.disabled = scorePending.has(key)
        reason.placeholder = '评分理由（可选）'; reason.maxLength = 2000; reason.value = skipped ? '' : (row.ownerReason ?? '')
        reason.setAttribute('aria-label', '交付评分理由 ' + row.displayId)
        for (let score = 1; score <= 5; score++) {
          const button = el('button', 'wb-btn' + (row.ownerScore === score ? ' is-active' : ''), String(score))
          button.disabled = scorePending.has(key)
          button.type = 'button'; button.setAttribute('aria-label', row.displayId + ' 评分 ' + score); button.setAttribute('aria-pressed', String(row.ownerScore === score))
          button.addEventListener('click', () => {
            if (pendingTeam !== undefined || (last?.selectedTeam ?? '') !== teamId || !card.isConnected || scorePending.has(key)) return
            const request = {}
            scorePending.set(key, request); syncScoreLocks()
            const currentTeam = (): boolean => teamGeneration === scoreTeamGeneration && pendingTeam === undefined && (last?.selectedTeam ?? '') === teamId
            const currentDOM = (): boolean => currentTeam() && generation === scoreRenderGeneration && card.isConnected
            void deps.scoreDeliverable!({ teamId, id: row.deliverableId, score, reason: reason.value }).then(out => {
              if (currentDOM()) note.textContent = out.ok === true ? '已评分' : String(out.error ?? out.code ?? '评分未确认')
              if (out.ok === true && currentTeam()) deps.refresh()
            }).catch(() => { if (currentDOM()) note.textContent = '评分未确认，请刷新核对后再试' }).finally(() => {
              if (scorePending.get(key) !== request) return
              scorePending.delete(key)
              syncScoreLocks() // new DOM and all same-delivery cards read the pane-owned lock
            })
          })
          controls.appendChild(button)
        }
        controls.append(reason, note); card.appendChild(controls)
      }
    }
    if (ticket.ended?.reason !== undefined) kv(card, '结束', ticket.ended.reason)
    for (const outbound of last?.outbound?.filter(row => row.ticketId === ticket.id) ?? []) {
      const detail = el('div', 'wb-sa-hint')
      detail.dataset.outbound = outbound.card
      const states: Record<string, string> = { waiting: '等待批准', sending: '发送中／待对账', unknown: '接纳未知', failed: '确认未发出或旧失败', refused: '对端拒收', sent: '已发送，等回执', answered: '已回执', declined: '未批准' }
      detail.append(el('strong', undefined, '对外请求：' + outbound.address), el('div', undefined, states[outbound.state] ?? outbound.state))
      if (outbound.task !== undefined) detail.append(el('div', undefined, 'task ' + outbound.task))
      if (outbound.error !== undefined) detail.append(el('div', undefined, outbound.error))
      detail.append(el('pre', 'wb-sa-hint', outbound.text))
      if (ticket.ended === undefined && !outbound.narrowRecovery && outbound.task !== undefined && ['failed', 'unknown', 'sending'].includes(outbound.state)) {
        const task = outbound.task
        const act = (action: string, label: string): HTMLButtonElement => {
          const button = el('button', 'wb-btn', label)
          button.type = 'button'
          button.addEventListener('click', () => {
            if (action === 'outbound-retry' && typeof window.confirm === 'function' && !window.confirm('只恢复原批准的目标与原文。服务端必须确认原尝试未投递；未知或已送达不会重发。继续？')) return
            button.disabled = true
            void send({ action, card_id: outbound.card, task_id: task }, undefined, action === 'outbound-retry' ? '外发已处理，请查看原尝试和回执' : '已对账，未请求再次发送').finally(() => { button.disabled = false })
          })
          return button
        }
        detail.append(act('outbound-reconcile', '核对原外发'))
        const lastAttempt = outbound.attempts?.at(-1)
        if (outbound.approval !== undefined && lastAttempt?.task === task && lastAttempt.delivery === 'not-sent') detail.append(act('outbound-retry', '恢复原批准外发'))
        else detail.append(el('div', undefined, '尚无明确未投递证据：先核对，不新卡、不重批、不重派。'))
      }
      if (!ticket.ended && outbound.state === 'failed' && outbound.task) {
        const teamId = last?.selectedTeam ?? '', row = { ...outbound, task: outbound.task }, formKey = JSON.stringify([teamId, row.card, row.task])
        let form = recoveryForms.get(formKey)
        if (!form) {
          form = createSenderRecovery({ row, teamId, act: deps.act, refresh: deps.refresh, closed: () => { recoveryForms.delete(formKey); builtFrom = ''; deps.refresh() }, current: () => recoveryVisible && pendingTeam === undefined && (last?.selectedTeam ?? '') === teamId && last?.settings.sources.a2a === true && last.settings.paused === false && last?.tickets.some(t => t.id === row.ticketId && !t.ended) === true && last?.outbound?.some(r => r.card === row.card && r.task === row.task && r.state === 'failed' && r.ticketId === row.ticketId && r.address === row.address && r.text === row.text) === true })
          recoveryForms.set(formKey, form)
        }
        form.sync(row); detail.append(form.root)
      }
      card.append(detail)
    }
    kv(card, '更新', `${ago(ticket.updatedAt, now)} · ${ticket.id}`)
    if (ticket.ended === undefined) {
      const actions = el('div', 'wb-sa-actions')
      const thread = workbenchThreadOf(ticket)
      // #888 D4: a question with an option that needs input is decided in 等你拍板 (text, files, or both); here it only says so.
      if (opts.answer === true && ticket.stage?.action === 'answer' && ticket.attention?.needsInput === true) {
        card.appendChild(el('div', 'wb-sa-hint wb-sa-needs-input', '这个问题有需要你填写的选项，请到「等你拍板」作答'))
      } else if (opts.answer === true && ticket.stage?.action === 'answer') {
        if (thread !== undefined) {
          const sendAnswer = (): void => { sendText(box, '回答', { action: 'request', thread }, '回答已送出') }
          const box = draftFor(thread, '回答这个问题', '回答这个问题（会作为这条需求的后续消息送给成员；Ctrl/⌘ + Enter 发送）', sendAnswer)
          const answer = el('button', 'wb-btn wb-btn-primary', '回答')
          answer.type = 'button'
          answer.addEventListener('click', sendAnswer)
          card.appendChild(box)
          actions.appendChild(answer)
        } else {
          // Its requester is an agent, so the question is the owner's to answer here.
          const sendAnswer = (): void => { sendText(box, '回答', { action: 'answer', ticket_id: ticket.id }, '回答已送出') }
          const box = draftFor(`ticket:${ticket.id}`, '回答这个问题', '回答这个问题（请求方是 agent，由你来答，答复会送给成员；Ctrl/⌘ + Enter 发送）', sendAnswer)
          const answer = el('button', 'wb-btn wb-btn-primary', '回答')
          answer.type = 'button'
          answer.addEventListener('click', sendAnswer)
          card.appendChild(box)
          actions.appendChild(answer)
        }
      }
      const retryable = ticket.delivery !== undefined || (person && (ticket.stage?.action === 'blocked' || ticket.stage?.action === 'failed'))
      if (retryable) {
        const retry = el('button', 'wb-btn', '重试工单（不重发外发）')
        retry.type = 'button'
        retry.addEventListener('click', () => { void send({ action: 'retry', ticket_id: ticket.id }, undefined, '已重试') })
        actions.appendChild(retry)
      }
      const stop = el('button', 'wb-btn', '停止')
      stop.type = 'button'
      stop.addEventListener('click', () => {
        if (typeof window.confirm === 'function' && !window.confirm(`停止工单「${ticket.title}」？成员会被告知不再做它。`)) return
        void send({ action: 'stop', ticket_id: ticket.id, reason: '属主在工作台停止' }, undefined, '已停止')
      })
      actions.appendChild(stop)
      card.appendChild(actions)
    }
    return card
  }

  function group(title: string, tone: '' | 'is-warn' | 'is-danger', children: HTMLElement[], empty?: string): HTMLElement {
    const g = el('div', `wb-led-group ${tone}`.trim())
    const head = el('div', 'wb-led-group-head')
    head.append(el('span', undefined, title), el('span', 'wb-led-group-hint', String(children.length)))
    g.appendChild(head)
    if (children.length === 0 && empty !== undefined) g.appendChild(el('div', 'wb-sa-hint', empty))
    g.append(...children)
    return g
  }

  function renderPerson(state: SaState): void {
    const problems = problemsOf(state, now).map(p => { const c = el('div', `wb-led-card is-${p.tone}`, p.text); return c })
    if (noTeam(state)) body.appendChild(el('div', 'wb-sa-hint', '本机没有 superagent 团队。要组队：先在画布上建队（总工 + 成员），再到「设置」里绑定'))
    if (problems.length > 0) body.appendChild(group('问题', 'is-danger', problems))
    if (pairingsBanner !== undefined) body.appendChild(pairingsBanner.root)
    if (decisionsGroup !== undefined) body.appendChild(decisionsGroup.root)
    body.appendChild(group('待你处理的工单', 'is-warn', personTickets(state).map(t => ticketCard(t, { answer: true })), '没有需要你处理的工单'))
  }

  function renderRequest(state: SaState): void {
    const key = draftKey('request')
    if (requestBox.dataset.draft !== key) { requestBox.dataset.draft = key; requestBox.value = readDrafts()[key] ?? '' }
    const form = el('div', 'wb-sa-form')
    form.append(requestBox, requestSend)
    if (!state.settings.sources.workbench) form.appendChild(el('div', 'wb-sa-hint', '工作台 Source 已关闭：需求不会被受理（到「设置」里打开）'))
    body.appendChild(form)
    const threads = state.threads.filter(t => t.ref.source === 'workbench').sort((a, b) => (b.lastAt ?? b.createdAt).localeCompare(a.lastAt ?? a.createdAt))
    const cards = threads.map(thread => {
      const card = el('div', 'wb-led-card wb-sa-thread')
      card.dataset.thread = thread.ref.id
      for (const t of thread.triggers) {
        const line = el('div', 'wb-sa-msg')
        line.append(el('span', 'wb-sa-who', '你'), el('span', 'wb-sa-text', t.text), el('span', 'wb-sa-when', ago(t.at, now)))
        card.appendChild(line)
      }
      for (const d of thread.decisions) {
        const reason = typeof d.reason === 'string' ? d.reason : (d.reason ?? []).map(r => r.text ?? r.values?.text ?? r.code ?? '').filter(Boolean).join('；')
        const row = el('div', 'wb-sa-decision', `总工：${DECISION[d.kind] ?? d.kind}${reason !== '' ? ` · ${reason}` : ''}${d.ticketId !== undefined ? ` · ${d.ticketId}` : ''}`)
        // Design superagent-reevaluate-note D3: the owner asks the router to judge a turned-down message again.
        if ((d.kind === 'ignore' || d.kind === 'unavailable') && thread.evaluating === null && (d.triggerIds ?? []).length > 0) {
          const again = el('button', 'wb-btn wb-sa-reevaluate', '重新判断')
          again.type = 'button'
          // One ask per click: the button turns off until the next render (design review: no repeated requeues).
          again.addEventListener('click', () => { again.disabled = true; for (const id of d.triggerIds ?? []) void send({ action: 'reevaluate', trigger_id: id }, undefined, '已请总工重新判断') })
          row.appendChild(again)
        }
        card.appendChild(row)
      }
      if (thread.evaluating !== null) card.appendChild(el('div', 'wb-sa-hint', '等总工决定…'))
      for (const r of thread.replies) {
        const line = el('div', `wb-sa-msg is-reply${r.status === 'dropped' ? ' is-danger' : ''}`)
        line.append(el('span', 'wb-sa-who', '团队'), el('span', 'wb-sa-text', r.message.text), el('span', 'wb-sa-when', r.status === 'sent' ? '' : r.status))
        card.appendChild(line)
      }
      const sendMore = (): void => { sendText(box, '要追加的话', { action: 'request', thread: thread.ref.id }, '已追加') }
      const box = draftFor(thread.ref.id, '在这条需求下追加', '在这条需求下追加（补充、回答、或要求停止；Ctrl/⌘ + Enter 发送）', sendMore)
      const more = el('button', 'wb-btn', '追加')
      more.type = 'button'
      more.addEventListener('click', sendMore)
      const actions = el('div', 'wb-sa-actions')
      actions.appendChild(more)
      card.append(box, actions)
      return card
    })
    body.appendChild(group('我的需求', '', cards, '还没有提过需求'))
  }

  function renderTickets(state: SaState): void {
    const open = state.tickets.filter(t => t.ended === undefined)
    body.appendChild(group('待你处理', 'is-warn', personTickets(state).map(t => ticketCard(t))))
    body.appendChild(group('进行中', '', open.filter(t => t.stage?.stage !== 'person').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(t => ticketCard(t))))
    const ended = state.tickets.filter(t => t.ended !== undefined).sort((a, b) => (b.ended?.at ?? '').localeCompare(a.ended?.at ?? '')).slice(0, 20)
    body.appendChild(group('已结束（最近 20）', '', ended.map(t => ticketCard(t)), '还没有结束的工单'))
  }

  function renderTeam(state: SaState): void {
    const s = state.settings
    const head = el('div', 'wb-led-card')
    kv(head, '画布团队', s.canvas ?? '未绑定')
    kv(head, '总工', s.router === undefined ? '未指定' : sessionName(s.router))
    kv(head, '接单模式', ACCEPT[s.acceptMode] ?? s.acceptMode)
    kv(head, 'A2A 地址', state.a2a.address ?? (s.sources.a2a ? '创建中…' : '未开启'))
    kv(head, '策略版本', state.policyVersion)
    if (s.paused) kv(head, '执行', '已暂停')
    body.appendChild(group('团队', '', [head]))
    const slot = (member: string): string => {
      const b = state.executor.bindings.find(x => x.member === member)
      if (b === undefined) return '空闲'
      const t = state.tickets.find(x => x.id === b.ticketId)
      return `在做「${t?.title ?? b.ticketId}」 · ${ago(b.at, now)}`
    }
    const repo = (member: string, card: HTMLElement): void => { const r = s.repos?.[member]; if (r !== undefined) kv(card, '仓库', r) }
    const change = (scope: string, card: HTMLElement): void => {
      const pending = state.ruleChanges?.pending[scope]
      if (pending !== undefined) kv(card, '待你确认的修改', `${pending.reason}：${describeRuleValue(pending.value)}`)
      const last = state.ruleChanges?.last[scope]
      if (last !== undefined) kv(card, '最近修改', `${ago(last.at, now)} · ${last.by === 'owner' ? '你在页面上改的' : `${sessionName(last.by)} 提议${last.message !== undefined ? `，你说：${last.message}` : ''}`}`)
    }
    const profile = (member: string, card: HTMLElement): void => {
      const p = s.profiles?.[member]
      if (p?.role !== undefined) kv(card, '角色', p.role)
      for (const rule of p?.rules ?? []) kv(card, `规则 ${rule.name}${rule.enabled ? '' : '（停用）'}`, rule.text)
      change(`member:${member}`, card)
    }
    const members = s.members.map(m => { const c = el('div', 'wb-led-card'); kv(c, s.observers?.includes(m) === true ? '观察者' : '成员', sessionName(m)); profile(m, c); repo(m, c); kv(c, '槽位', slot(m)); return c })
    const remote = s.remoteMembers.map(r => { const c = el('div', 'wb-led-card'); kv(c, '远端成员', r.ref); profile(r.ref, c); repo(r.ref, c); kv(c, '主机', r.url); kv(c, '钉住公钥', fingerprint(r.key)); kv(c, '槽位', slot(r.ref)); return c })
    body.appendChild(group('成员池', '', [...members, ...remote], '没有成员'))
    if (state.casts !== undefined) body.appendChild(castsGroup(state, state.casts))
    if (callsGroup !== undefined) body.appendChild(callsGroup.root)
    const teamRules = el('div', 'wb-led-card')
    for (const rule of s.rules ?? []) kv(teamRules, `规则 ${rule.name}${rule.enabled ? '' : '（停用）'}`, rule.text)
    change('team', teamRules)
    const dispatchRules = el('div', 'wb-led-card')
    if (s.dispatch !== undefined && s.dispatch !== '') kv(dispatchRules, '派单规则', s.dispatch)
    change('dispatch', dispatchRules)
    const ruleCards = [teamRules, dispatchRules].filter(card => card.childElementCount > 0)
    body.appendChild(group('团队规则', '', ruleCards, '还没有团队规则'))
    const queued = state.tickets.filter(t => t.ended === undefined && t.stage?.stage === 'working' && t.stage.action === 'queued')
    if (queued.length > 0) body.appendChild(group('排队', 'is-warn', queued.map(t => {
      const c = el('div', 'wb-led-card')
      const line = el('div', 'wb-sa-queued', `${t.title} · ${ago(t.createdAt, now)}`)
      c.appendChild(line)
      scheduling(t, c, line)
      return c
    })))
    if (s.serves !== undefined) {
      const c = el('div', 'wb-led-card')
      if (s.serves.team !== undefined) kv(c, '画布团队', s.serves.team)
      kv(c, '团队宿主', s.serves.url)
      kv(c, '钉住公钥', fingerprint(s.serves.key))
      kv(c, '本机成员', s.serves.members.map(sessionName).join('、') || '无')
      body.appendChild(group('本机为别的团队干活', '', [c]))
    }
  }

  /**
   * #902 S4: 待投卡 — the observer's casts as the owner sees them: three switches, each member's casting on or off, the
   * cards still waiting and the armed releases, each with 撤回. Every change here needs the owner's login (rule fields).
   */
  function castsGroup(state: SaState, c: SaCasts): HTMLElement {
    const s = state.settings
    const save = (settings: Json, okText: string): void => { void send({ action: 'settings', settings }, undefined, okText) }
    const head = el('div', 'wb-led-card wb-sa-casts')
    const toggle = (label: string, on: boolean, field: string): void => {
      const row = el('label', 'wb-sa-check')
      const box = el('input', '')
      box.type = 'checkbox'
      box.checked = on
      box.addEventListener('change', () => { save({ [field]: box.checked }, `${label}：${box.checked ? '已打开' : '已关闭'}`) })
      row.append(box, document.createTextNode(` ${label}`))
      head.appendChild(row)
    }
    toggle('允许观察者投卡', c.on, 'observerCast')
    toggle('允许观察者写定制卡', c.draft, 'observerCardDraft')
    toggle('允许观察者「触发」总工', c.triggerRouter, 'observerTriggerRouter')
    const targets = [s.router, ...s.members].filter((id): id is string => typeof id === 'string' && s.observers?.includes(id) !== true)
    for (const id of targets) {
      const row = el('div', 'wb-sa-cast-member')
      const off = c.off.includes(id)
      row.appendChild(el('span', '', `${sessionName(id)}${id === s.router ? '（总工）' : ''}：${off ? '已停用投卡' : '可投卡'}`))
      const button = el('button', 'wb-btn', off ? '恢复投卡' : '停用投卡')
      button.type = 'button'
      button.addEventListener('click', () => {
        if (off) { save({ castOff: c.off.filter(x => x !== id) }, `${sessionName(id)}：已恢复投卡`); return }
        // #913 review 2: turning a member off also withdraws what waits for it; say what could not be withdrawn.
        void (async () => {
          try {
            const result = await deps.act({ action: 'settings', settings: { castOff: [...c.off, id] } })
            if (result.ok !== true) { say(`没有成功：${String(result.error ?? result.code ?? '未知原因')}`, 'danger'); return }
            say(castOffText(sessionName(id), result.castOff as CastOffReceipt | undefined), castOffFailed(result.castOff as CastOffReceipt | undefined) ? 'danger' : undefined)
            deps.refresh()
          } catch (error) { say(`没有成功：${String(error)}`, 'danger') }
        })()
      })
      row.appendChild(button)
      head.appendChild(row)
    }
    head.appendChild(el('div', 'wb-sa-hint', '观察者按业务场景给本队会话投工坊卡或模板卡；卡只是提示，不是指令，也不授予权限。这里的开关和停用需要在已登录的界面里改。'))
    const cards: HTMLElement[] = [head]
    if (c.available === false) cards.push(el('div', 'wb-sa-hint', '这台主机的提示词模板插件还不支持投卡队列，看不到排着的卡。'))
    const withdraw = (card: HTMLElement, session: string, id: string): void => {
      const button = el('button', 'wb-btn', '撤回')
      button.type = 'button'
      button.addEventListener('click', () => { void send({ action: 'cast-withdraw', session_id: session, id }, undefined, '已撤回') })
      card.appendChild(button)
    }
    for (const w of c.waiting ?? []) {
      const card = el('div', 'wb-led-card')
      kv(card, '排给', sessionName(w.session_id))
      kv(card, '卡', w.name ?? w.id)
      const asked = w.requested ?? w.mode ?? 'insert'
      kv(card, '方式', `${CAST_MODE[asked] ?? asked}${w.legacy === true ? '（早期投卡，未记来源）' : ''}`)
      if (w.reason !== undefined && w.reason !== '') kv(card, '原因', w.reason)
      if (typeof w.basis === 'string') kv(card, '依据', w.basis)
      if (w.at !== undefined) kv(card, '投于', ago(w.at, now))
      withdraw(card, w.session_id, w.id)
      cards.push(card)
    }
    const title = (id: string): string => state.tickets.find(t => t.id === id)?.title ?? id.slice(0, 8)
    for (const r of c.releases ?? []) {
      const card = el('div', 'wb-led-card')
      kv(card, '挂给', sessionName(r.session_id))
      kv(card, '卡', r.template_id)
      kv(card, '条件', releaseWhenText(r.when, title))
      kv(card, '放出方式', CAST_MODE[r.then] ?? r.then)
      if (r.reason !== undefined && r.reason !== '') kv(card, '原因', r.reason)
      if (r.basis !== undefined) kv(card, '依据', r.basis)
      kv(card, '过期', new Date(r.expiresAt).toLocaleString())
      withdraw(card, r.session_id, r.id)
      cards.push(card)
    }
    if (cards.length === 1 && c.available !== false) cards.push(el('div', 'wb-sa-hint', '没有排着或挂着的卡'))
    return group('待投卡', '', cards)
  }

  function renderSettings(state: SaState): void {
    const team = state.selectedTeam ?? ''
    if (settingsForm === undefined || !settingsDirty || settingsTeam !== team) { settingsTeam = team; settingsForm = buildSettings(state.settings, state.canvases ?? []) }
    body.appendChild(settingsForm)
    if (scopeSection !== undefined) body.appendChild(scopeSection.root)
    // The team's recent settings saves: who, when, and what moved (rules keep their own 最近修改; this is the rest).
    const history = state.settingsHistory ?? []
    if (history.length > 0) {
      const block = el('div', 'wb-led-card')
      block.appendChild(el('div', 'wb-kv-k', '设置保存记录（最近）'))
      for (const row of history.slice(0, 10)) {
        const item = el('div', 'wb-sa-hist')
        item.append(el('span', 'wb-sa-when', `${ago(row.at, now)} · ${row.by === 'owner' ? '属主' : row.by}`))
        for (const change of row.changes.slice(0, 8)) item.appendChild(el('div', 'wb-sa-hist-line', `${change.field}：${change.from} → ${change.to}`))
        block.appendChild(item)
      }
      body.appendChild(block)
    }
  }

  function buildSettings(s: SaSettings, canvases: readonly string[]): HTMLElement {
    const form = el('div', 'wb-sa-form wb-sa-settings')
    const joined = sessions.filter(x => x.joined === true)
    const unsaved = el('span', 'wb-sa-unsaved', '有未保存的修改')
    const dirty = (on: boolean): void => { settingsDirty = on; unsaved.hidden = !on }
    dirty(false)
    const mark = (): void => { dirty(true) }
    const label = (text: string, input: HTMLElement): HTMLElement => { const l = el('label', 'wb-sa-field'); l.append(el('span', 'wb-kv-k', text), input); return l }

    // Design v5: the team is a canvas team; composing it happens on the canvas, binding it here.
    const canvas = el('select', 'wb-sa-select')
    canvas.setAttribute('aria-label', '画布团队')
    canvas.appendChild(new Option('（不绑定）', ''))
    for (const name of canvases) canvas.appendChild(new Option(name, name, false, name === s.canvas))
    if (s.canvas !== undefined && !canvases.includes(s.canvas)) canvas.appendChild(new Option(`${s.canvas}（已不存在）`, s.canvas, false, true))
    canvas.addEventListener('change', mark)
    form.appendChild(label('画布团队', canvas))

    const router = el('select', 'wb-sa-select')
    router.setAttribute('aria-label', '总工')
    router.appendChild(new Option('（不指定）', ''))
    for (const x of joined) router.appendChild(new Option(sessionName(x.id) + unloaded(x), x.id, false, x.id === s.router))
    if (s.router !== undefined && !joined.some(x => x.id === s.router)) router.appendChild(new Option(`${s.router}（不在线）`, s.router, false, true))
    router.addEventListener('change', mark)
    form.appendChild(label('总工', router))

    const members = el('div', 'wb-sa-hint', s.members.length + s.remoteMembers.length === 0 ? '（画布团队里除总工外还没有成员）' : [...s.members.map(sessionName), ...s.remoteMembers.map(r => r.ref)].join('、'))
    members.setAttribute('aria-label', '成员')
    form.appendChild(label('成员（来自画布）', members))

    const mode = el('select', 'wb-sa-select')
    mode.setAttribute('aria-label', '接单模式')
    for (const [value, text] of Object.entries(ACCEPT)) mode.appendChild(new Option(text, value, false, value === s.acceptMode))
    mode.addEventListener('change', mark)
    form.appendChild(label('接单模式', mode))

    // Which model each role's sessions run (owner 2026-11-10): a picker from DSH's catalog, free text when it cannot be read.
    const modelRow = (text: string, which: 'router' | 'member'): HTMLInputElement => {
      const input = el('input', 'wb-sa-input wb-sa-model')
      input.type = 'text'
      input.setAttribute('list', `wb-sa-models-${which}`)
      input.placeholder = 'provider/model（留空：不动会话自己的选择）'
      const current = s.models?.[which]
      input.value = current === undefined ? '' : `${current.provider}/${current.model}`
      input.addEventListener('input', mark)
      const list = el('datalist')
      list.id = `wb-sa-models-${which}`
      form.appendChild(list)
      form.appendChild(label(text, input))
      return input
    }
    const routerModel = modelRow('总工模型', 'router')
    const memberModel = modelRow('成员模型（观察者同此）', 'member')
    void deps.models?.().then(catalog => {
      const rows: string[] = []
      for (const group of Array.isArray(catalog.providers) ? catalog.providers as ReadonlyArray<Record<string, unknown>> : []) {
        for (const model of Array.isArray(group.models) ? group.models as ReadonlyArray<Record<string, unknown>> : []) {
          if (typeof group.id === 'string' && typeof model.id === 'string') rows.push(`${group.id}/${model.id}`)
        }
      }
      for (const which of ['router', 'member'] as const) {
        const list = form.querySelector<HTMLDataListElement>(`#wb-sa-models-${which}`)
        if (list === null) continue
        for (const value of rows) list.appendChild(new Option(value, value))
      }
    }).catch(() => undefined)

    const flag = (text: string, on: boolean): HTMLInputElement => {
      const box = el('input'); box.type = 'checkbox'; box.checked = on
      box.addEventListener('change', mark)
      form.appendChild(label(text, box))
      return box
    }
    const wb = flag('工作台 Source', s.sources.workbench)
    const a2a = flag('A2A Source', s.sources.a2a)
    const paused = flag('暂停执行', s.paused)
    const fields = buildTeamFields(s, sessionName, mark, () => { void send({ action: 'sync-github-allowed' }, () => { dirty(false) }, 'GitHub 账号已同步') })
    form.append(...fields.nodes)

    // The owner's prompt supplements (owner 2026-11-10, 对照上游): how the team talks, and what delivery looks like.
    // Empty is the default; the presets' own text cannot be edited, and on a clash it stands.
    const promptBox = (text: string, which: 'communication' | 'delivery', aria: string): HTMLTextAreaElement => {
      const box = el('textarea', 'wb-sa-input wb-sa-prompt')
      box.rows = 3
      box.setAttribute('aria-label', aria)
      box.maxLength = 4000
      box.placeholder = '（留空：按预设默认）'
      box.value = s.prompts?.[which] ?? ''
      box.addEventListener('input', mark)
      form.appendChild(label(text, box))
      return box
    }
    const communication = promptBox('沟通方式补充说明', 'communication', '沟通方式补充说明')
    const delivery = promptBox('交付要求补充说明', 'delivery', '交付要求补充说明')
    void communication; void delivery

    const save = el('button', 'wb-btn wb-btn-primary', '保存')
    save.type = 'button'
    save.addEventListener('click', () => {
      const pick = (input: HTMLInputElement): Json | null | undefined => {
        const text = input.value.trim()
        if (text === '') return null
        const slash = text.indexOf('/')
        if (slash <= 0 || slash === text.length - 1) { say('模型写成 provider/model，例如 deepseek/deepseek-chat', 'danger'); input.focus(); return undefined }
        return { provider: text.slice(0, slash), model: text.slice(slash + 1) }
      }
      const routerPick = pick(routerModel), memberPick = pick(memberModel)
      if (routerPick === undefined || memberPick === undefined) return
      // Models ride along only when a picker changed (review of #566): an untouched save keeps the stored choices, effort included.
      const shown = (which: 'router' | 'member'): string => { const m = s.models?.[which]; return m === undefined ? '' : `${m.provider}/${m.model}` }
      const routerChanged = routerModel.value.trim() !== shown('router'), memberChanged = memberModel.value.trim() !== shown('member')
      // Only the changed picker is named: the host keeps an unnamed one as saved, and '' clears a named one.
      const models: Json = { ...(routerChanged ? { router: routerPick ?? '' } : {}), ...(memberChanged ? { member: memberPick ?? '' } : {}) }
      const patch: Json = { canvas: canvas.value === '' ? null : canvas.value, router: router.value === '' ? null : router.value, acceptMode: mode.value, sources: { workbench: wb.checked, a2a: a2a.checked }, paused: paused.checked, ...(routerChanged || memberChanged ? { models } : {}) }
      const edited = fields.patch()
      if ('error' in edited) { say(edited.error, 'danger'); return }
      // The GitHub switch rides in sources only when it changed (design github-issues G7).
      const { sources: githubSource, ...rest } = edited.patch as Json & { sources?: Json }
      Object.assign(patch, rest)
      if (githubSource !== undefined) patch.sources = { ...(patch.sources as Json), ...githubSource }
      // Prompts ride along only when one actually changed (review of #567): untouched saves keep their own owner-proof
      // lane, and a host with no login saves ordinary settings without a 403.
      const saved = s.prompts ?? {}
      const nextCommunication = communication.value, nextDelivery = delivery.value
      const communicationChanged = (nextCommunication.trim() === '' ? undefined : nextCommunication) !== saved.communication
      const deliveryChanged = (nextDelivery.trim() === '' ? undefined : nextDelivery) !== saved.delivery
      if (communicationChanged || deliveryChanged) {
        // Clearing one box sends '' for it explicitly (host: '' clears that one; both-empty '' would too, but '' is only
        // sent for what actually changed) - prompts: null would clear both (#567 second review).
        const prompts: Json = { ...(communicationChanged ? { communication: nextCommunication } : {}), ...(deliveryChanged ? { delivery: nextDelivery } : {}) }
        Object.assign(patch, { prompts })
      }
      void send({ action: 'settings', settings: patch }, () => { dirty(false) }, '设置已保存')
    })
    const reset = el('button', 'wb-btn', '放弃修改')
    reset.type = 'button'
    reset.addEventListener('click', () => { dirty(false); render() })
    const actions = el('div', 'wb-sa-actions')
    actions.append(unsaved, save, reset)
    form.append(actions, el('div', 'wb-sa-hint', '团队就是一支画布团队：在画布上建队、增删成员（含远端成员），这里只绑定画布并从中指定总工。总工用 superagent-router 预设，本机成员用 superagent-member 预设，能自己开工单的观察者用 superagent-observer 预设（成员也能提议新工作，由总工决定接不接、派给谁）；团队里的会话不再加入别的画布。'))
    return form
  }

  function render(): void {
    scoreRenderGeneration++
    for (const [key, b] of navButtons) {
      const on = key === view
      b.classList.toggle('is-active', on)
      b.setAttribute('aria-selected', String(on))
      b.tabIndex = on ? 0 : -1
    }
    body.replaceChildren()
    builtFrom = viewKey()
    builtAt = now
    // Until the switched-to team's state arrives, the old team's would show under the new name, and act() already
    // writes to the new team: nothing is built from it.
    if (last === undefined || pendingTeam !== undefined) { body.appendChild(el('div', 'wb-sa-hint', '正在读取团队状态…')); return }
    if (last === null) { body.appendChild(el('div', 'wb-sa-hint', '这台主机没有运行 superagent 团队')); return }
    if (view === 'person') renderPerson(last)
    else if (view === 'request') renderRequest(last)
    else if (view === 'tickets') renderTickets(last)
    else if (view === 'team') renderTeam(last)
    else renderSettings(last)
    applyFocus()
  }

  function select(next: SaView): void {
    for (const form of recoveryForms.values()) form.invalidate()
    recoveryForms.clear()
    view = next
    try { window.localStorage.setItem(VIEW_KEY, next) } catch { /* per-viewer convenience only */ }
    render()
  }

  /** A search result the person clicked: show it where it lives, and flash it. */
  let pendingFocus: { readonly kind: string; readonly id: string } | undefined
  function locate(kind: string, row: Record<string, unknown>): void {
    const id = String(row.id ?? '')
    if (id === '') return
    pendingFocus = { kind, id }
    const wanted: SaView = kind === 'ticket' ? 'tickets' : 'request'
    if (view !== wanted) { for (const form of recoveryForms.values()) form.invalidate(); recoveryForms.clear(); view = wanted }
    render()
  }

  function applyFocus(): void {
    const focus = pendingFocus
    pendingFocus = undefined
    if (focus === undefined) return
    const node = focus.kind === 'ticket' ? body.querySelector(`[data-ticket="${focus.id}"]`) : body.querySelector(`[data-thread="${focus.id}"]`) ?? body.querySelector(`[data-thread="${String(focus.id)}"]`)
    if (node instanceof HTMLElement) {
      node.scrollIntoView?.({ block: 'center' })
      node.classList.add('is-flash')
      setTimeout(() => { node.classList.remove('is-flash') }, 1600)
    }
  }

  function focusVisible(node: HTMLElement): boolean { try { return node.matches(':focus-visible') } catch { return false } }

  /**
   * What the view is built from, minus what moves without changing it: the A2A Source stamps its health on every read
   * round (`at`), which the view does not show.
   */
  function viewKey(): string {
    const shown = last === undefined || last === null ? last ?? null
      : { ...last, a2a: { ...last.a2a, health: Object.fromEntries(Object.entries(last.a2a.health).map(([k, h]) => [k, { state: h.state, detail: h.detail }])) } }
    return JSON.stringify([view, shown, sessions])
  }

  function update(state: SaState | null, rows: readonly SaSession[], at: number): { badge: string; tone?: RailTone } {
    if (pendingTeam !== undefined) {
      if (state !== null && state.selectedTeam !== pendingTeam) return { badge: '' }
      pendingTeam = undefined
    }
    if (last && (!state || (last.selectedTeam ?? '') !== (state.selectedTeam ?? ''))) { callsGroup?.reset(); scopeSection?.reset(); scoreTeamGeneration++; for (const form of recoveryForms.values()) form.invalidate(); recoveryForms.clear() }
    last = state
    sessions = rows
    now = at
    syncTeams(state)
    // The poll rebuilds the view only when what it shows changed (or a minute passed, for the "n 分钟前" times), and never
    // under the person's hands: not while a control inside the pane has focus (a box being typed in, a button reached by
    // keyboard), and not in the middle of a press, which a rebuild would swallow.
    const active = document.activeElement
    const typing = active instanceof HTMLElement && root.contains(active) && (active.tagName === 'TEXTAREA' || active.tagName === 'SELECT' || active.tagName === 'INPUT')
    // A button keeps focus after a mouse click; only keyboard focus (focus-visible) holds the view still.
    const keyboard = active instanceof HTMLElement && body.contains(active) && focusVisible(active)
    const busy = pressing || typing || keyboard
    const changed = viewKey() !== builtFrom || at - builtAt >= 60_000
    if (changed && !busy) render()
    if (state === null) return { badge: '' }
    void decisionsGroup?.refresh()
    void pairingsBanner?.refresh()
    // Read only while the 团队 view is on: the other views never show it. A read that lands redraws just this group.
    if (view === 'team') void callsGroup?.refresh()
    if (view === 'settings') void scopeSection?.refresh()
    // The rail badge counts every team's waiting tickets: the picker names the other teams' counts, and a badge that
    // showed only this team's would hide them (an owner on one team never learned another needed them).
    const waiting = personTickets(state).length + (decisionsGroup?.waiting() ?? 0) + (pairingsBanner?.waiting() ?? 0) + (state.teams ?? []).reduce((n, team) => n + (team.id !== state.selectedTeam ? team.waiting ?? 0 : 0), 0)
    const problems = problemsOf(state, at)
    if (problems.some(p => p.tone === 'danger')) return { badge: String(waiting + problems.length), tone: 'danger' }
    return waiting + problems.length > 0 ? { badge: String(waiting + problems.length), tone: 'warn' } : { badge: '' }
  }

  root.addEventListener('pointerdown', () => { pressing = true })
  for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, () => { pressing = false })
  render()
  return { root, update, select, setRecoveryVisible, focusDecision: (cardId: string) => { select('person'); decisionsGroup?.focus(cardId) }, focusPairing: (id: string) => { select('person'); pairingsBanner?.focus(id) } }
}

const REPORT: Readonly<Record<string, string>> = { progress: '进展', waiting: '等待', ready: '已就绪', blocked: '受阻', failed: '失败', dropped: '无需做' }
const DECISION: Readonly<Record<string, string>> = { accept: '接单', attach: '并入工单', stop: '停止', ignore: '不接', reopen: '重开', unavailable: '暂时无法判断' }
const ACCEPT: Readonly<Record<string, string>> = { off: '关（只接明确请求）', observe: '观察（推断的只记录）', auto: '自动（按规则接推断的）' }
