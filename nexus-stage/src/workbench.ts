/**
 * The A2A workbench: one DOM client UI for human AI researchers and agents
 * to OPERATE the network. Since 0.6.2 the 2D spatial planning board and the
 * operational panels are MERGED into one responsive shell — the board is the
 * stage (canvas mode, default while the host serves the canvas face) and the
 * directory/ledger/activity/plan panels ride a collapsible side rail; when
 * the canvas face is down the panels become the main stack (data mode).
 * Narrow screens turn the rail into a drawer and the inspector into a
 * bottom sheet (CSS media queries only — the DOM contract is stable).
 *
 * Discipline (inherited from the planning view it absorbed):
 * - Pure DOM, no WebGL, no three, no framework: every row is a textContent
 *   write, so attacker-shaped labels stay text.
 * - The workbench never fabricates capability: dead-letter rows act through
 *   the real abandon seam (deps); quick dispatch POSTs through the host's
 *   own /__dsh_a2a/dispatch face (since 0.6.9), never a fabricated route.
 * - update() re-renders data regions wholesale but never touches the
 *   dispatch textarea (user input survives polls); rail collapse, section
 *   state, and the active mode are view state kept across updates.
 * @module nexus-stage/workbench
 */
import { createChatDrawer, type ChatTarget } from './wb-chat'
import { createSeatNameEditor } from './seat-name-editor'
import { createCliHomePicker, type CliHomeOptions } from './cli-home-picker'
import { createMemberProvenancePicker, type ProvenanceChoice } from './member-provenance-picker'
import { createRailTabs } from './wb-rail'
import { shutTop } from './planning-menus'
import { createSuperagentPane, type SaState, type SuperagentPaneDeps } from './wb-superagent'
import { createHostPairingsPanel, type HostPairingsDeps, type HostPairingsPanel } from './wb-host-pairings'
import { createPairingsBanner } from './wb-pairings'
import { createReceiverRecovery, type RecoveryJson } from './request-recovery-panel'
import { DIRECTORY_FILTERS, learnLogTitle, loadLogTitles, renderDirectory, type DirFilter } from './wb-directory'
import { ledgerFacts, renderLedger as paintLedger } from './wb-ledger'
import { nameInto, teamLabel } from './wb-names'
import { asleep, sleepLine, type SleepFacts } from './sleep'
import { remoteMember, remotePeer, remoteSourceKey } from './remote-source'

/** One pending ledger row from /state `tasks`. */
export interface PendingRow {
  readonly taskId: string
  readonly team: string
  readonly peer?: string
  readonly startedAt: number
  readonly status: string
  readonly direction?: string
  readonly receiptExpected?: boolean
  readonly settleable?: boolean
  /**
   * First line of the dispatched message. A row without it is unreadable:
   * `direct-8f3a1c2b · dsh · 3h` says nothing about whether to nudge,
   * abandon, or go read the receipt — the operator's whole question is
   * WHAT is owed. Absent on rows persisted before the field existed.
   */
  readonly brief?: string
}

/** One dead-lettered row from /state `tasksDead`. */
export interface DeadRow {
  readonly taskId: string
  readonly team: string
  readonly peer?: string
  readonly startedAt: number
  readonly deadAt: number
  readonly reason?: string
  /** First line of the dispatched message (see {@link PendingRow.brief}). */
  readonly brief?: string
  /** gh#31: which side of the wire this row served (absent on old hosts). */
  readonly direction?: 'inbound' | 'outbound'
}

/** gh#31: one archived row from /state `archived` (newest first) — the
 *  per-task outcome for a task that left the ledger. Fields past `summary`
 *  are absent on hosts that predate them. */
export interface ArchivedRow {
  readonly taskId: string
  readonly team: string
  readonly resolvedAt: number
  readonly outcome: string
  readonly summary?: string
  readonly peer?: string
  readonly startedAt?: number
  /** How the row left the book: a receipt, a content echo, or the caller
   *  (abandon / cancel — both archive with outcome 'abandoned'). */
  readonly endedBy?: 'receipt' | 'echo' | 'abandoned' | 'cancelled'
  /** A receipt arrived after the caller had already ended the row. */
  readonly late?: boolean
  /** gh#68: present (false) only when the row never expected a receipt — a
   *  fire-forget send; absent on receipt-expected rows and older hosts. */
  readonly receiptExpected?: false
  readonly direction?: 'inbound' | 'outbound'
  readonly brief?: string
}

/** gh#41: one tracked peer's published canvas organization (full-card
 *  canvasOrg) — the board renders REMOTE team frames from these rows. */
export interface PeerOrgRow {
  readonly url: string
  readonly unreachable?: boolean
  readonly org: ReadonlyArray<{ name: string; team: string; members: readonly string[] }>
}

/** One session row from /state `sessions` (live, asleep or cold joined). */
export interface SessionRow extends SleepFacts {
  readonly accepting?: boolean
  readonly memberRef?: string
  /** #650: the agent preset a live local session runs (absent when unknown). */
  readonly preset?: string
  readonly id: string
  readonly label: string
  readonly team: string
  readonly name?: string
  readonly seatName?: string
  readonly description?: string
  readonly workspace?: string
  readonly joined?: boolean
  /** Final scoped assembly lacks at least one registered node section (#174). */
  readonly nodePromptMissing?: boolean
  /** Canvas teams this session is a member of (0.6.6). */
  readonly canvasTeams?: readonly string[]
}

/** One remote team row from /state `remote`. */
export interface RemoteRow {
  readonly memberRef?: string
  readonly team: string
  readonly unreachable?: boolean
  readonly name?: string
  readonly origin?: string
  readonly via?: string
  readonly workspace?: string
  /** The harness it says it runs in (harness-names.ts). */
  readonly harness?: string
  readonly legacy?: boolean
  /** Canvas teams on this host that carry this remote handle as a member. */
  readonly canvasTeams?: readonly string[]
}

/** One canvas member: a local bare session id or a zone-qualified remote
 *  handle (`zone/id8`) — remote members are routed by the directory, never
 *  woken locally (0.6.6 unified team model). */
export interface CanvasMemberRow {
  readonly provenance?: 'legacy-inferred' | 'unknown'
  readonly id: string
  readonly team?: string
  readonly joined?: boolean
  readonly live?: boolean
  readonly remote?: boolean
  /** Present only for CLI refs: null means the linked home is ambiguous or unknown. */
  readonly cliHome?: string | null
  readonly cliHeld?: boolean
  readonly cliHomeCleared?: boolean
}

/** One canvas team from /state `canvas.teams`. */
export interface CanvasTeamRow {
  readonly name: string
  readonly team: string
  readonly members: readonly CanvasMemberRow[]
  /** #650: the team's address `<zone>/canvas/<name>@<fp8>`, and whether it is a superagent team taking requests. */
  readonly id?: string
  readonly superagentTeam?: boolean
}

/** One activity-ring entry. */
export interface ActivityRow {
  readonly ts: number
  readonly dir: 'in' | 'out' | 'fwd'
  readonly team: string
  readonly peer: string
  readonly ok: boolean
}

/** What a person sent from this page to a session or a canvas, with the answer, or the last word before one comes, and beside it what came since. */
export interface SentWork {
  readonly taskId: string
  readonly address: string
  readonly brief: string
  readonly at: string
  readonly ended?: boolean
  readonly last?: SentAnswer
  readonly beside?: readonly SentAnswer[]
}
type SentAnswer = { readonly at: string; readonly from: string; readonly disposition: string; readonly outcome?: string; readonly summary: string; readonly question?: string; readonly settled: boolean }

/** The HTTP answer of an address that did not give another host what it asked for; `moved` is the origin it leads on to. */
type Shut = { readonly status: number; readonly moved?: string }

/** The /state subset the workbench consumes (additive fields ignored). */
export interface StateBody {
  readonly zone?: string
  readonly version?: string
  readonly sessions?: readonly SessionRow[]
  readonly canvas?: { teams?: readonly CanvasTeamRow[]; revision?: number; memberSlots?: ReadonlyArray<{ name: string; member: string; ownerKey: string | null; provenance: string; suspended: boolean; compatibilityInference: boolean }>; retainedMembers?: ReadonlyArray<{ team: string; member: string; suspended: boolean; records: readonly unknown[] }> }
  /** gh#20 W-A/W-C: the peer row carries the link badge source, the host
   *  rail's label/version/last-contact facts (absent on older hosts). */
  readonly peers?: ReadonlyArray<{
    url: string
    score?: number
    link?: 'linked' | 'stranger'
    verified?: boolean
    name?: string
    version?: string
    lastContactAt?: number
    /** gh#24: whether the last contact attempt succeeded. */
    lastContactOk?: boolean
    /** The HTTP answer it failed with, when there was one. */
    lastContactShut?: Shut
  }>
  /** How other hosts get in here: the port of A2A's own, when one is set, and what they met at this host's address if not its card. */
  readonly host?: {
    readonly peerPort?: { readonly port: number; readonly open: boolean; readonly why?: string }
    readonly addressShut?: Shut & { readonly url: string }
  }
  readonly remote?: readonly RemoteRow[]
  /** The command-line identities that have their home on this host. */
  readonly clients?: ReadonlyArray<{ readonly team: string; readonly name: string; readonly offline?: boolean; readonly harness?: string }>
  readonly activity?: readonly ActivityRow[]
  readonly inFlight?: ReadonlyArray<{ team: string; peer: string; startedAt: number }>
  readonly tasks?: readonly PendingRow[]
  readonly tasksStaleCount?: number
  readonly tasksDead?: readonly DeadRow[]
  /** gh#31: per-task outcomes for rows that left the ledger (bounded). */
  readonly archived?: readonly ArchivedRow[]
  readonly sent?: readonly SentWork[]
  /** gh#41 fleet planning: each tracked peer's published canvas org. */
  readonly peerOrg?: readonly PeerOrgRow[]
  /** Production feedback 2026-11-14: the board's 协作提示 (parsed tolerantly by scope-hints-chip.ts). */
  readonly scopeHints?: unknown
  readonly archivedCount?: number
  /** Settled-archive split by verdict (the receipt outcome vocabulary — 'completed' | 'rejected' | 'failed' | … | 'abandoned' — or 'unclassified'). */
  readonly archivedSplit?: Readonly<Record<string, number>>
  readonly idempotency?: {
    window?: number
    pending?: number
    settled?: number
    claimsFresh?: number
    replays?: number
    conflicts?: number
  }
}

/** What the workbench can DO — the seams tests drive. */
export interface WorkbenchDeps {
  now(): number
  /** gh#41 fleet planning: each tracked peer's published canvas org. */
  peerOrg?: readonly PeerOrgRow[]
  /** gh#34: read the owner three-key panel state (GET /__dsh_a2a/owner-settings). */
  ownerSettingsRead?(): Promise<{ ok: boolean; seatNames?: Record<string, string>; teamScope?: boolean; announce?: boolean; announceRestartPending?: boolean; error?: string }>
  /** gh#34: write owner panel changes; true on success (POST the same face). */
  memberAccept?(id: string, accepting: boolean): Promise<{ ok: boolean; error?: string }>
  ownerSettingsWrite?(changes: { seatNames?: Record<string, string>; teamScope?: boolean; announce?: boolean }): Promise<{ ok: boolean; restartNeeded?: boolean; error?: string }>
  /** Same-origin browser-owner request-recovery grant/revoke, never a peer proxy. */
  requestRecovery?(body: RecoveryJson): Promise<RecoveryJson>
  /** gh#41 fleet planning: regulate a REMOTE peer's canvas team (this host
   *  signs the envelope and forwards; the peer's link gate authorizes). */
  fleetCanvasOp?(peer: string, op: 'create' | 'add-member' | 'remove-member' | 'remove', name: string, id?: string): Promise<{ ok: boolean; members?: string[]; error?: string }>
  /** Abandon one dead-lettered task via the control route. True on success. */
  abandon(taskId: string, reason: string): Promise<boolean>
  /** Canvas team member change via the control route (0.6.6): `id` is a
   *  local session id or a zone-qualified remote handle. True on success. */
  canvasOp(action: 'add-member' | 'remove-member', name: string, id: string, home?: string, peer?: string): Promise<boolean | { ok: boolean; error?: string }>
  cliHomeOptions?(name: string, id: string): Promise<CliHomeOptions>
  confirmMember?(name: string, id: string, replacement: string, revision: number, expectedOwner: string | null, peer?: string): Promise<{ ok: boolean; error?: string }>
  regulateSuspended?(action: 'restore-suspended' | 'delete-suspended', name: string, id: string, revision: number, expected: readonly unknown[]): Promise<{ ok: boolean; error?: string }>
  /** Quick dispatch (0.6.9): POST /__dsh_a2a/dispatch as a human gesture —
   *  one message to a routing team, async delivery, receipt lands in the
   *  ledger. Optional — without it the 快派 form hides. */
  dispatchQuick?(team: string, message: string): Promise<{ ok: boolean; task_id?: string; reply?: string; error?: string }>
  /** Inline transcript (0.6.11): the tail of a LOCAL session's own
   *  conversation log, read-only. Optional — without it the block hides. */
  sessionLog?(id: string): Promise<{ ok: boolean; messages?: Array<{ role: string; text: string }>; error?: string }>
  /** 0.6.12: list every local session holding a log artifact (newest first) —
   *  the reading face is host-scoped, so archived and never-joined sessions
   *  appear here even when the network directory shows no local rows. */
  sessionLogList?(): Promise<{ ok: boolean; sessions?: Array<{ id: string; mtimeMs: number; sizeBytes: number }>; count?: number; error?: string }>
  /** 0.6.15: remote transcript via the local proxy — ?team=<zone/id8>
   *  resolves the publishing peer through the directory, ?peer=<base-url>
   *  reads one tracked peer directly. Without id the peer answers its
   *  readable-session listing. Optional — without it remote/peer chat
   *  shows the honest where-the-records-live note. */
  remoteSessionLog?(query: { team?: string; peer?: string; id?: string; limit?: number }): Promise<{ ok: boolean; messages?: Array<{ role: string; text: string }>; sessions?: Array<{ id: string; mtimeMs: number; sizeBytes: number }>; error?: string; via?: string }>
  /** Copy text to the clipboard; drafts are pasteable task briefs. Says whether it is there now: the browser may refuse. */
  copy(text: string): Promise<boolean>
  // 0.6.10: openLocal/openRemote (0.6.7/0.6.8 jump affordances) removed by
  // ruling — 禁止任何跳转，全部使用响应式布局. dispatchQuick is the only
  // reach primitive and it stays on this page.
  /** The spatial planning board. Optional: without it the shell stays in
   *  data mode permanently. `available()` mirrors the host's canvas face
   *  (state.canvas !== undefined) and gates canvas mode. */
  board?: {
    readonly root: HTMLElement
    activate(): void
    deactivate(): void
    available(): boolean
  }
  /** superagent v4 PR-E: the 团队 tab's writes (POST /__dsh_a2a/superagent). Optional — without it the tab never shows. */
  superagent?: SuperagentPaneDeps
  /** #838 S2e: browser-owner host-pairing panel (GET/POST /__dsh_a2a/pair). Optional — omitted when absent. */
  hostPairings?: HostPairingsDeps
}

/** Display name for one node: session title, then team, then label. */
function displayName(node: { name?: string; team?: string; label?: string }): string {
  return node.name ?? node.team ?? node.label ?? ''
}

function ageText(ms: number, now: number): string {
  const s = Math.max(0, Math.round((now - ms) / 1000))
  if (s < 90) return `${s}s`
  const m = Math.round(s / 60)
  if (m < 90) return `${m}m`
  const h = Math.round(m / 60)
  if (h < 48) return `${h}h`
  return `${Math.round(h / 24)}d`
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className !== undefined) node.className = className
  return node
}

function textRow(parent: HTMLElement, label: string, value: string): void {
  const row = el('div', 'wb-kv')
  row.appendChild(el('span', 'wb-kv-k')).textContent = label
  row.appendChild(el('span', 'wb-kv-v')).textContent = value
  parent.appendChild(row)
}

type Selection =
  | { kind: 'canvas'; row: CanvasTeamRow }
  | undefined

/** The rail sections. */
export type WorkbenchSection = 'directory' | 'hosts' | 'ledger' | 'activity' | 'plan' | 'team'


/** Legacy deep-link targets: 'board' focuses the stage, sections open a rail section. */
export type WorkbenchTab = 'board' | WorkbenchSection

/** Which face fills the stage. */
export type WorkbenchMode = 'canvas' | 'data'

export interface Workbench {
  readonly root: HTMLElement
  /** Remove the workbench-owned responsive listener and invalidate recovery drafts; never cancels server work. */
  dispose(): void
  /** Feed one /state poll (or null while the first fetch is out). */
  update(state: StateBody | null): void
  /** Feed one GET /__dsh_a2a/superagent poll: null when the host runs no superagent team (the 团队 tab hides). */
  updateSuperagent(state: SaState | null): void
  /** #838 S2e: refresh the browser-owner host-pairing panel (GET /__dsh_a2a/pair) and sync the 主机 tab badge. */
  refreshHostPairings(): Promise<void>
  /** Current stage mode: the board while the canvas face is up, else data. */
  readonly mode: () => WorkbenchMode
  /** Focus a target: 'board' converges on canvas mode (no-op while the
   *  canvas face is down); a section un-collapses its rail panel. */
  selectTab(key: WorkbenchTab): void
  /** A node was picked on the planning board (0.6.13): resolve it against
   *  the latest state and open the right-side chat drawer for it. */
  openNodeChat(id: string): void
  /** T8 deep link: open the 团队 tab at this decision card. */
  openDecision(cardId: string): void
}

/** Bare host:port of a peer url (workbench-local twin of federation's
 *  helper — this module keeps a zero-import posture). */
function peerHostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** Rail tabs (2026-10-23): 主机 moved up next to 目录 — host health was the
 *  last accordion section and sat below the fold. */
const SECTION_DEFS: ReadonlyArray<{ key: WorkbenchSection; label: string }> = [
  { key: 'directory', label: '目录' },
  { key: 'hosts', label: '主机' },
  { key: 'ledger', label: '台账' },
  { key: 'activity', label: '活动' },
  { key: 'plan', label: '待办' },
  { key: 'team', label: '团队' },
]

const inField = (at: EventTarget | null): boolean => at instanceof HTMLTextAreaElement || at instanceof HTMLInputElement || at instanceof HTMLSelectElement

/** What a space presses. Anywhere else it writes, or turns the pages of what scrolls. */
const PRESSED = 'button, [role="button"], .p-node'

/**
 * A key held down does the same thing over and over, each time a request of its own: within `page` Enter, a space and Delete
 * act once. They go on where they write or take away what is written, and a space where it turns pages.
 */
export function pressOnce(page: HTMLElement): void {
  page.addEventListener('keydown', ev => {
    const at = ev.target as Element
    const acts = ev.key === 'Enter' ? !(at instanceof HTMLTextAreaElement) : ev.key === ' ' ? at.matches(PRESSED) : (ev.key === 'Delete' || ev.key === 'Backspace') && !inField(at)
    if (ev.repeat && acts) { ev.preventDefault(); ev.stopPropagation() }
  }, true)
}

export function createWorkbench(deps: WorkbenchDeps): Workbench {
  const board = deps.board
  let mode: WorkbenchMode = 'data'
  let selection: Selection
  let last: StateBody | null = null
  // Directory view state (survives polls): unified search + category filter.
  let searchText = ''
  let dirFilter: DirFilter = 'all'
  // Canvas add-member form cache (static DOM re-mounted across polls; keyed
  // by team name — same trick as draftForm so inputs survive the 3s poll).
  let canvasForm: { name: string; form: HTMLFormElement; pick: HTMLSelectElement; manual: HTMLInputElement; busy: boolean } | null = null
  const cliHomeForms = new Map<string, HTMLFormElement>()
  const provenanceForms = new Map<string, HTMLElement>()
  // Request lifetime belongs to this workbench, never to a mounted inspector form.
  const memberAddRequests = new Map<string, { busy: boolean; message: string; failed: boolean }>()
  // Quick-dispatch form (0.6.9), cached per target routing team the same
  // draftForm way: a textarea's draft must survive the 3s poll remount.
  /** By team: what was not sent yet is still there when its card opens again; under the form, what was sent to it from here. */
  const dispatchForms = new Map<string, { form: HTMLFormElement; text: HTMLTextAreaElement; note: HTMLElement; sent: HTMLElement }>()
  // 0.6.12: readable local logs (host-scope list, newest first). Refreshed
  // opportunistically per poll; rows render in the directory's 本机日志 section.
  let logRows: Array<{ id: string; mtimeMs: number; sizeBytes: number }> = []
  /** How many logs the host holds (the list face caps at 50); from the listing's count. */
  let logTotal: number | undefined
  /** Learned 本机日志 titles: the first user line of a transcript, captured
   *  when the chat drawer loads it (the list face carries no titles). */
  const logTitles = loadLogTitles()
  let logRowsBusy = false
  let directoryDragging = false

  const root = el('div', 'wb')
  root.setAttribute('data-testid', 'wb-root')

  // ── Static skeleton: built once, update() only rewrites data regions. ──
  const header = el('header', 'wb-header')
  const menuBtn = el('button', 'wb-icon-btn wb-menu')
  menuBtn.type = 'button'
  menuBtn.dataset.testid = 'wb-menu'
  menuBtn.setAttribute('aria-label', '打开目录抽屉')
  menuBtn.setAttribute('aria-expanded', 'false')
  menuBtn.textContent = '☰'
  const setRailOpen = (open: boolean, restoreFocus = false): void => {
    root.classList.toggle('is-rail-open', open)
    menuBtn.setAttribute('aria-expanded', String(open))
    syncRecoveryView()
    if (!open && restoreFocus) menuBtn.focus()
  }
  /** Whether the rail lies over the page as a drawer right now: on a wide screen it never does (workbench.css). */
  const isDrawer = (): boolean => root.classList.contains('is-rail-open') && window.innerWidth < 1024
  menuBtn.addEventListener('click', () => {
    setRailOpen(!root.classList.contains('is-rail-open'))
    if (isDrawer()) railCloseBtn.focus() // the drawer lies over the button that opened it
  })
  header.appendChild(menuBtn)
  const title = el('div', 'wb-title')
  title.appendChild(el('span', 'wb-title-main')).textContent = 'A2A 工作台'
  const versionBadge = el('span', 'wb-badge')
  title.appendChild(versionBadge)
  header.appendChild(title)
  // gh#34 owner three-key panel: the header gear opens the inspector panel
  // (teamScope / announce) — 远程建联三件不再翻配置文件。
  const ownerBtn = el('button', 'wb-icon-btn wb-owner-btn')
  ownerBtn.type = 'button'
  ownerBtn.dataset.testid = 'wb-owner-btn'
  ownerBtn.setAttribute('aria-label', '主人设置')
  ownerBtn.setAttribute('aria-expanded', 'false')
  ownerBtn.title = '主人设置：席位名 / 可见性 / 发布'
  ownerBtn.textContent = '⚙'
  ownerBtn.addEventListener('click', () => {
    if (ownerPanelOpen) { shutOwnerPanel(); renderInspector(); return }
    ownerPanelOpen = true
    ownerBtn.setAttribute('aria-expanded', 'true')
    renderOwnerPanel()
  })
  const shutOwnerPanel = (): void => {
    ownerPanelOpen = false
    ownerBtn.setAttribute('aria-expanded', 'false')
    recoveryOwner?.invalidate()
  }
  /** Back to what lay below it: the card that was open, or nothing. */
  const leaveOwnerPanel = (): void => { shutOwnerPanel(); renderInspector(); ownerBtn.focus() }
  header.appendChild(ownerBtn)
  const headerStats = el('div', 'wb-header-stats')
  header.appendChild(headerStats)
  const railToggle = el('button', 'wb-icon-btn wb-rail-toggle')
  railToggle.type = 'button'
  railToggle.dataset.testid = 'wb-rail-toggle'
  railToggle.setAttribute('aria-label', '折叠/展开侧栏')
  railToggle.setAttribute('aria-expanded', 'true')
  railToggle.textContent = '◧'
  railToggle.addEventListener('click', () => {
    const collapsed = root.classList.toggle('is-rail-collapsed')
    railToggle.setAttribute('aria-expanded', String(!collapsed))
    syncRecoveryView()
    // The stage width changed while the board fills it → re-sync its view
    // size (idempotent; focus side effect is harmless in a shell toggle).
    if (mode === 'canvas' && board !== undefined) board.activate()
  })
  header.appendChild(railToggle)

  const body = el('div', 'wb-body')
  // Rail tabs (2026-10-23, wb-rail): one panel per pane, each with its own
  // scroll. Panes are created once and re-parented between tab panels
  // (canvas mode) and the stage stack (data mode).
  const railTabs = createRailTabs(SECTION_DEFS, {
    onChange: key => {
      syncRecoveryView()
      if (key === 'hosts') void refreshHostPairings()
    },
  })
  const rail = railTabs.root
  // Narrow screens (<1024px): the fixed drawer covers the header ☰ trigger,
  // so give the drawer its own close header and a tap-outside backdrop scrim.
  const railDrawerHead = el('div', 'wb-rail-head')
  railDrawerHead.appendChild(el('span', 'wb-rail-head-title')).textContent = '工作台侧栏'
  const railCloseBtn = el('button', 'wb-icon-btn wb-rail-close')
  railCloseBtn.type = 'button'
  railCloseBtn.setAttribute('aria-label', '关闭侧栏')
  railCloseBtn.textContent = '✕'
  railCloseBtn.addEventListener('click', () => setRailOpen(false, true))
  railDrawerHead.appendChild(railCloseBtn)
  rail.prepend(railDrawerHead)
  const railScrim = el('div', 'wb-rail-scrim')
  railScrim.setAttribute('aria-hidden', 'true')
  railScrim.addEventListener('click', () => setRailOpen(false, true))

  const directoryBody = el('div', 'wb-directory')
  directoryBody.addEventListener('dragstart', event => {
    const target = event.target as HTMLElement | null
    if (target?.closest('[draggable=true]')) directoryDragging = true
  })
  directoryBody.addEventListener('dragend', () => {
    directoryDragging = false
    queueMicrotask(() => renderSidebar())
  })
  // Directory toolbar: unified search + category filter chips (0.6.6). Built
  // once above the re-rendered list so the input keeps focus and its text
  // across polls; filtering is pure frontend over /state.
  const directoryTools = el('div', 'wb-dir-tools')
  const searchInput = document.createElement('input')
  searchInput.className = 'wb-search'
  searchInput.type = 'search'
  searchInput.placeholder = '搜索：名称 / 队 / 会话 / 节点'
  searchInput.setAttribute('aria-label', '统一搜索目录')
  searchInput.addEventListener('input', () => {
    searchText = searchInput.value.trim().toLowerCase()
    renderSidebar()
  })
  searchInput.addEventListener('keydown', ev => {
    if (ev.key === 'Escape' && searchInput.value !== '') {
      ev.preventDefault()
      ev.stopPropagation()
      searchInput.value = ''
      searchText = ''
      renderSidebar()
    }
  })
  directoryTools.appendChild(searchInput)
  const filterRow = el('div', 'wb-filters')
  for (const def of DIRECTORY_FILTERS) {
    const chip = el('button', 'wb-filter')
    chip.type = 'button'
    chip.textContent = def.label
    chip.dataset.filter = def.key
    chip.title = def.hint
    chip.addEventListener('click', () => {
      dirFilter = def.key
      renderSidebar()
    })
    filterRow.appendChild(chip)
  }
  directoryTools.appendChild(filterRow)
  railTabs.panel('directory').appendChild(directoryTools)
  railTabs.panel('directory').appendChild(directoryBody)

  const ledgerPane = el('section', 'wb-pane')
  const activityPane = el('section', 'wb-pane')
  const planPane = el('section', 'wb-pane')
  // gh#20 W-C: the host rail pane (one row per tracked peer), plus #838 S2e browser-owner host-pairings panel below it.
  const hostsPane = el('section', 'wb-pane')
  const hostsList = el('div', 'wb-hosts-list')
  hostsPane.appendChild(hostsList)
  let hostPairingsPanel: HostPairingsPanel | undefined
  if (deps.hostPairings !== undefined) {
    const rawHostPairings = deps.hostPairings
    hostPairingsPanel = createHostPairingsPanel({
      ...rawHostPairings,
      now: rawHostPairings.now ?? deps.now,
      onChange: () => {
        rawHostPairings.onChange?.()
        updateHostsBadge()
      },
    })
    hostsPane.appendChild(hostPairingsPanel.root)
  }
  // A terminal that asks for the owner's delegate is allowed on the 团队 pane; a host without one asks here.
  const terminals = deps.superagent?.pairings === undefined ? undefined : createPairingsBanner({ ...deps.superagent.pairings, onChange: updateHostsBadge })
  // superagent v4 PR-E: the 团队 pane, shown only while the host answers a superagent state.
  const superagentPane = deps.superagent === undefined ? undefined : createSuperagentPane(deps.superagent)
  let teamOn = false
  const dataPanes: ReadonlyArray<[WorkbenchSection, HTMLElement]> = [
    ['ledger', ledgerPane],
    ['activity', activityPane],
    ['plan', planPane],
    ['hosts', hostsPane],
    ...(superagentPane !== undefined ? [['team', superagentPane.root] as [WorkbenchSection, HTMLElement]] : []),
  ]
  // Without superagent writes the 团队 tab never shows.
  railTabs.setHidden('team', true)

  const stage = el('main', 'wb-stage')
  const boardPane = el('section', 'wb-stage-board')
  if (board !== undefined) {
    boardPane.appendChild(board.root)
    stage.appendChild(boardPane)
  }
  const dataStack = el('div', 'wb-data')

  const inspector = el('aside', 'wb-inspector')
  const inspectorHead = el('div', 'wb-inspector-head')
  inspectorHead.appendChild(el('span', 'wb-inspector-title')).textContent = '详情'
  const inspectorClose = el('button', 'wb-icon-btn')
  inspectorClose.type = 'button'
  inspectorClose.setAttribute('aria-label', '关闭详情')
  inspectorClose.textContent = '✕'
  inspectorClose.addEventListener('click', () => select(undefined))
  inspectorHead.appendChild(inspectorClose)
  inspector.appendChild(inspectorHead)
  const inspectorBody = el('div', 'wb-inspector-body')
  inspector.appendChild(inspectorBody)

  pressOnce(root)

  // Escape closes what lies on top, one thing at a time: a narrow screen's side drawer, the conversation (its own listener
  // comes after this one), what is open on the board, the owner's settings, the card. In a field the key is the field's:
  // there it clears a search and, with an input method, drops the word being typed.
  const onShellKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key !== 'Escape' || ev.defaultPrevented || !root.isConnected || (chat.isOpen() && !isDrawer())) return
    if (inField(ev.target)) return
    if (isDrawer()) setRailOpen(false, true)
    else if (board === undefined || !shutTop(board.root)) {
      if (ownerPanelOpen) leaveOwnerPanel()
      else if (selection !== undefined) select(undefined)
      else return
    }
    ev.preventDefault()
  }
  document.addEventListener('keydown', onShellKeyDown)

  // ── Node chat drawer (0.6.13; rewritten 2026-10-23 as wb-chat) ──
  // Clicking a node — on the planning board or a directory row — opens the
  // conversation as a right-side chat: thread + composer + receipt tracking.
  const chat = createChatDrawer({
    now: deps.now,
    sessionLog: deps.sessionLog,
    remoteSessionLog: deps.remoteSessionLog,
    dispatchQuick: deps.dispatchQuick,
    onTranscript: (target, messages) => {
      if (target.kind !== 'log' && target.kind !== 'session') return
      if (learnLogTitle(logTitles, target.id, messages)) renderSidebar()
    },
  })

  stage.appendChild(dataStack)
  body.appendChild(railScrim)
  body.appendChild(rail)
  body.appendChild(stage)
  body.appendChild(inspector)
  body.appendChild(chat.root)
  root.appendChild(header)
  root.appendChild(body)

  /** Move the data panes to their mode home: rail sections while the board
   *  owns the stage, the stage stack when the board is out. */
  function placePanes(m: WorkbenchMode): void {
    for (const [key, pane] of dataPanes) {
      const home = m === 'canvas' ? railTabs.panel(key) : dataStack
      // Data mode: the pane lives on the stage, so its tab steps aside.
      const off = key === 'team' && !teamOn
      railTabs.setHidden(key, m !== 'canvas' || off)
      pane.classList.toggle('is-hidden', off)
      if (pane.parentElement !== home) home.appendChild(pane)
    }
    syncRecoveryView(m)
  }

  let recoveryDisposed = false
  const onRecoveryResize = (): void => { if (!recoveryDisposed && root.isConnected) syncRecoveryView() }
  window.addEventListener('resize', onRecoveryResize)

  function syncRecoveryView(m: WorkbenchMode = mode): void {
    if (recoveryDisposed) return
    const railVisible = !root.classList.contains('is-rail-collapsed') && (window.innerWidth > 1023 || root.classList.contains('is-rail-open'))
    superagentPane?.setRecoveryVisible(teamOn && (m === 'data' || railTabs.selected() === 'team' && railVisible))
  }

  function syncMode(): void {
    const canvasUp = board !== undefined && board.available()
    const next: WorkbenchMode = canvasUp ? 'canvas' : 'data'
    if (next !== mode) superagentPane?.setRecoveryVisible(false)
    root.dataset.mode = next
    boardPane.classList.toggle('is-hidden', next !== 'canvas')
    dataStack.classList.toggle('is-hidden', next === 'canvas')
    placePanes(next)
    if (next !== mode) {
      if (board !== undefined) {
        if (next === 'canvas') board.activate()
        else board.deactivate()
      }
      mode = next
    }
  }

  function clear(node: HTMLElement): HTMLElement {
    while (node.firstChild !== null) node.removeChild(node.firstChild)
    return node
  }

  /** What had the focus when the card opened: it gets it back when the card goes. */
  let cardFrom: Element | null = null
  function select(next: Selection): void {
    if (ownerPanelOpen) shutOwnerPanel()
    leaveRail()
    const inCard = inspector.contains(document.activeElement)
    if (next !== undefined && !inCard) cardFrom = document.activeElement
    selection = next
    // Canvas add-member form is cached per team name (draftForm trick):
    // drop it whenever the selection moves off its team.
    if (next?.kind !== 'canvas' || canvasForm?.name !== next.row.name) canvasForm = null
    // Of the quick-dispatch forms, those with something not sent yet stay.
    for (const [team, { text }] of dispatchForms) if (text.value.trim() === '') dispatchForms.delete(team)
    renderInspector()
    if (next === undefined && inCard && cardFrom instanceof HTMLElement) cardFrom.focus({ preventScroll: true })
  }

  /** Narrow screens: picking from the drawer closes it so the stage shows. The row cannot be seen any more: ☰ takes the focus. */
  function leaveRail(): void { setRailOpen(false, isDrawer()) }

  // ── Directory section ──
  function renderSidebar(): void {
    // Keep the native source connected until drop/dragend, including async log-list refreshes.
    if (directoryDragging) return
    // Filter chips reflect the live view state (built once, toggled here).
    for (let i = 0; i < filterRow.children.length; i++) {
      const node = filterRow.children[i] as HTMLElement
      const active = node.dataset.filter === dirFilter
      node.classList.toggle('is-active', active)
      node.setAttribute('aria-pressed', String(active))
    }
    if (last === null) {
      directoryBody.replaceChildren(el('div', 'wb-muted'))
      directoryBody.firstElementChild!.textContent = '载入中…'
      railTabs.setBadge('directory', '')
      return
    }
    const badge = renderDirectory(directoryBody, {
      state: last,
      logs: logRows,
      logTotal,
      titles: logTitles,
      search: searchText,
      filter: dirFilter,
      now: deps.now(),
      openChat,
      selectCanvas: (row) => select({ kind: 'canvas', row }),
      resetFilter: () => {
        searchInput.value = ''
        searchText = ''
        dirFilter = 'all'
        renderSidebar()
        searchInput.focus()
      },
    })
    railTabs.setBadge('directory', badge)
  }

  /**
   * gh#20 W-C: the host rail — one row per tracked peer host. Each row is a
   * HOST card: operator-facing label (the peer's published card name, host
   * fallback), the W-A tri-state badge (link class + verified mark), a
   * health lamp driven by the last-contact recency (green ≤60s, amber
   * ≤5min, gray older/never — tooltip carries the exact timestamp), and the
   * peer's published version chip. Clicking drills down: the peer chat
   * drawer (remote log entry) rides the existing face.
   */
  function updateHostsBadge(): void {
    const waiting = (hostPairingsPanel?.waiting() ?? 0) + (terminals?.root.parentElement === hostsPane ? terminals.waiting() : 0)
    if (last === null) {
      railTabs.setBadge('hosts', waiting > 0 ? `待确认 ${String(waiting)}` : '', waiting > 0 ? 'warn' : undefined)
      return
    }
    const peers = last.peers ?? []
    const peerPart = peers.length > 0 ? `${String(peers.filter(row => row.link === 'linked').length)}/${String(peers.length)}` : ''
    if (waiting > 0) {
      railTabs.setBadge('hosts', peerPart !== '' ? `${peerPart} · 待确认 ${String(waiting)}` : `待确认 ${String(waiting)}`, 'warn')
    } else {
      railTabs.setBadge('hosts', peerPart)
    }
  }

  let hostPairingsBusy = false
  async function refreshHostPairings(): Promise<void> {
    if (hostPairingsPanel === undefined || hostPairingsBusy) return
    hostPairingsBusy = true
    try {
      await hostPairingsPanel.refresh()
    } finally {
      hostPairingsBusy = false
      updateHostsBadge()
    }
  }

  function renderHosts(): void {
    const pane = clear(hostsList)
    if (last === null) {
      updateHostsBadge()
      return
    }
    const now = deps.now()
    const peers = [...(last.peers ?? [])].sort((a, b) => {
      const rank = (row: { link?: string }): number => row.link === 'linked' ? 0 : 1
      return rank(a) - rank(b) || (b.score ?? 0) - (a.score ?? 0)
    })
    updateHostsBadge()
    const why = (text: string): void => { pane.appendChild(el('div', 'wb-host-why')).textContent = text }
    /** What a login answers to one who brings no password: another host is turned away by it like anybody. */
    const isLogin = ({ status, moved }: Shut): boolean => moved === undefined && (status === 401 || status === 403 || (status >= 300 && status < 400))
    const { peerPort, addressShut } = last.host ?? {}
    if (peerPort?.open === false) why(`给别的宿主用的端口 ${String(peerPort.port)} 没有开成${peerPort.why === undefined ? '' : `（${peerPort.why}）`}。多半是 DSH 前面的登录还占着这个号：给登录换一个端口，本机每 5 秒再试一次。`)
    else if (addressShut !== undefined) {
      const next = addressShut.moved !== undefined ? `它转到 ${addressShut.moved}：把 originClaimUrl 改成那个地址，别的宿主的 peers 里也用它。`
        : !isLogin(addressShut) ? ''
          : peerPort === undefined ? 'DSH 前面的登录把它们也挡在外面，给 A2A 开一个独立端口（peerPort）就好，登录照旧。'
            : new URL(addressShut.url).port === String(peerPort.port) ? `那个地址上的 ${String(peerPort.port)} 还被 DSH 前面的登录占着：给登录换一个端口。`
              : `那里是 DSH 前面的登录；给它们开的端口是 ${String(peerPort.port)}，把 originClaimUrl 改成它的地址。`
      why(`别的宿主进不来：它们在 ${addressShut.url} 读本机名片，得到的是 HTTP ${String(addressShut.status)}。${next}`)
    }
    if (peers.length === 0) {
      pane.appendChild(el('div', 'wb-nodelist-empty')).textContent = '暂无 tracked peer——配 peers 种子或等 referral 到达'
      return
    }
    for (const row of peers) {
      const host = peerHostOf(row.url)
      const lineEl = el('div', 'wb-host-row')
      // Health lamp (gh#24 semantics): recency alone lied — a FAILED fresh
      // contact glowed green. Tiers by age: ≤60s live / ≤5min warm /
      // beyond cold, overridden by the OUTCOME: a recent failure (≤5min)
      // is red regardless of the live/warm band, and a never-contacted
      // peer is the hollow unknown state.
      const lamp = el('span', 'wb-host-lamp')
      const last = row.lastContactAt
      const age = last === undefined ? undefined : now - last
      const ok = row.lastContactOk
      if (age === undefined) lamp.classList.add('is-unknown')
      else if (ok === false && age <= 5 * 60_000) lamp.classList.add('is-fail')
      else if (age <= 60_000) lamp.classList.add('is-live')
      else if (age <= 5 * 60_000) lamp.classList.add('is-warm')
      else lamp.classList.add('is-cold')
      lamp.title = last === undefined
        ? '尚无接触记录'
        : `最近接触 ${ageText(last, now)}${ok === false ? '（失败）' : ok === true ? '（成功）' : ''}`
      lineEl.appendChild(lamp)
      // Label: the peer's published name, host fallback.
      lineEl.appendChild(el('span', 'wb-host-name')).textContent = row.name !== undefined && row.name !== '' ? row.name : host
      // W-A badge: link class + verified mark.
      const badge = el('span', `wb-host-badge ${row.link === 'linked' ? 'is-linked' : 'is-stranger'}`)
      badge.textContent = `${row.link === 'linked' ? 'linked' : 'stranger'} ${row.verified === true ? '✓' : '✗'}`
      // The tooltip follows the verified mark (gh#24): a linked ✗ must not
      // claim a valid signature.
      badge.title = row.link === 'linked'
        ? `已建立运营者链接（互种、经中继配对或 canvas 引用）；${row.verified === true ? '验签有效' : '尚未持有验签通过的卡片'}`
        : '无运营者关系（验签 ≠ 关系）'
      lineEl.appendChild(badge)
      // Version chip from the warm card.
      if (row.version !== undefined && row.version !== '') {
        lineEl.appendChild(el('span', 'wb-host-ver')).textContent = row.version
      }
      lineEl.appendChild(el('span', 'wb-host-url mono')).textContent = host
      lineEl.setAttribute('role', 'button')
      lineEl.tabIndex = 0
      lineEl.title = `${row.url} · score ${String(row.score ?? 0)}`
      const drill = (): void => { openChat({ kind: 'peer', id: `peer-${host}`, title: row.name !== undefined && row.name !== '' ? row.name : host, sub: host, url: row.url }) }
      lineEl.addEventListener('click', drill)
      lineEl.addEventListener('keydown', ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); drill() } })
      pane.appendChild(lineEl)
      const shut = ok === false ? row.lastContactShut : undefined
      if (shut?.moved !== undefined) why(`这个地址转到 ${shut.moved}：把本机 peers 里的这一条改成它。`)
      else if (shut !== undefined && isLogin(shut)) why(`那边的 DSH 前面有登录（HTTP ${String(shut.status)}），把本机也挡在外面：名片读不到，消息送不进去。请那边给 A2A 开一个独立端口（peerPort）。`)
    }
  }

  // ── Ledger pane (wb-ledger) ──
  function renderLedger(): void {
    if (last === null) { ledgerPane.replaceChildren(); railTabs.setBadge('ledger', ''); return }
    const state = last
    const resolve = (team: string): ChatTarget | undefined => {
      const session = (state.sessions ?? []).find(row => row.team === team)
      if (session !== undefined) return { kind: 'session', id: session.id, title: displayName(session), sub: session.team, team: session.team, live: session.live }
      const remote = (state.remote ?? []).find(row => row.team === team)
      if (remote !== undefined) return { kind: 'remote', team: remote.team, title: displayName(remote), sub: remote.team, row: remote }
      return undefined
    }
    const out = paintLedger(ledgerPane, {
      state,
      now: deps.now(),
      abandon: (taskId, reason) => deps.abandon(taskId, reason),
      canOpenTeam: (team) => resolve(team) !== undefined,
      openTeam: (team) => {
        const target = resolve(team)
        if (target === undefined) return false
        openChat(target)
        return true
      },
    })
    railTabs.setBadge('ledger', out.badge, out.tone)
  }

  // ── Activity pane ──
  /** A team cell: the name when known (wb-names), else the id. */
  function teamCell(line: HTMLElement, state: StateBody, team: string): void {
    nameInto(line.appendChild(el('span', 'wb-row-team')), state, team)
  }

  function renderActivity(): void {
    const pane = clear(activityPane)
    if (last === null) return
    const now = deps.now()
    const flights = last.inFlight ?? []
    railTabs.setBadge('activity', flights.length > 0 ? String(flights.length) : '', flights.length > 0 ? 'accent' : undefined)
    const head = el('div', 'wb-pane-head')
    head.textContent = `在途 ${flights.length} · 活动 ${last.activity?.length ?? 0}`
    pane.appendChild(head)
    if (flights.length > 0) {
      const sub = el('div', 'wb-pane-subhead')
      sub.textContent = '在途路由'
      pane.appendChild(sub)
      for (const row of flights) {
        const line = el('div', 'wb-row')
        line.appendChild(el('span', 'wb-row-dir')).textContent = '→'
        teamCell(line, last, row.team)
        line.appendChild(el('span', 'wb-row-meta')).textContent = `${row.peer} · ${ageText(row.startedAt, now)}`
        pane.appendChild(line)
      }
    }
    const ringHead = el('div', 'wb-pane-subhead')
    ringHead.textContent = '活动环（最新在前）'
    pane.appendChild(ringHead)
    const ring = last.activity ?? []
    if (ring.length === 0) {
      pane.appendChild(el('div', 'wb-muted')).textContent = '暂无活动'
      return
    }
    for (const row of ring) {
      const line = el('div', 'wb-row')
      const dir = el('span', 'wb-row-dir')
      dir.textContent = row.dir === 'fwd' ? '⇢' : row.dir === 'out' ? '→' : '←'
      if (row.ok !== true) dir.classList.add('is-fail')
      line.appendChild(dir)
      teamCell(line, last, row.team)
      line.appendChild(el('span', 'wb-row-meta')).textContent = `${row.peer} · ${ageText(row.ts, now)}`
      line.appendChild(el('span', 'wb-row-badges')).textContent = row.ok === true ? '' : '失败'
      pane.appendChild(line)
    }
  }

  // ── Plan pane: derived actions + dispatch drafting ──
  function planActions(state: StateBody): Array<{ severity: 'high' | 'normal'; text: string; brief?: string; ledgerGroup?: string; ledgerLabel?: string }> {
    const now = deps.now()
    const actions: Array<{ severity: 'high' | 'normal'; text: string; brief?: string; ledgerGroup?: string; ledgerLabel?: string }> = []
    // One definition with the 台账 tab: fire-forget expiries are bookkeeping,
    // not dead letters (review L1), and only OUR stale sends are nudgeable.
    const facts = ledgerFacts(state, now)
    if (facts.deadLetters.length > 0) {
      actions.push({ severity: 'high', text: `清账 ${facts.deadLetters.length} 条死信（目标早已离开或死信化，无回执可期）`, ledgerGroup: '死信', ledgerLabel: '去台账' })
    }
    // (The old `age > 1h && settleable === true` never fired against a real
    // host — the server's settleable means receipt-expected AND age < 1h.)
    for (const row of facts.stale) {
      // Quote the original ask: a nudge that only repeats a task id makes
      // the target re-derive WHAT was owed, and the target is exactly the
      // session that already failed to answer once.
      const subject = row.brief === undefined || row.brief === '' ? '' : `「${row.brief}」`
      actions.push({
        severity: 'normal',
        text: `催办 ${row.taskId} → ${teamLabel(state, row.team)}（等待 ${ageText(row.startedAt, now)} 无回执）${subject}`,
        brief: `a2a_route 催收回执：task ${row.taskId}（team ${row.team}）${subject === '' ? '' : `原任务「${row.brief}」`}已派发 ${ageText(row.startedAt, now)}，请回报结果或回执。`,
      })
    }
    // Cold sessions are one action, not one per session: they share the same
    // remedy (open them in the GUI), and a list of identical lines buried the
    // actions that differ. A sleeping one asks for nothing: what comes for it wakes it.
    const cold = (state.sessions ?? []).filter(row => row.live !== true && !asleep(row)).map(row => displayName(row))
    if (cold.length > 0) {
      const names = cold.slice(0, 3).join('、') + (cold.length > 3 ? ` 等 ${cold.length} 个` : '')
      actions.push({ severity: 'normal', text: `冷会话 ${cold.length} 个（${names}）：在 GUI 打开即可唤醒加入面` })
    }
    const conflicts = state.idempotency?.conflicts ?? 0
    if (conflicts > 0) {
      actions.push({ severity: 'high', text: `幂等冲突 ${conflicts} 例：人工核查 UNIQUE-ization 流量`, ledgerGroup: '取证', ledgerLabel: '查看取证' })
    }
    return actions
  }

  let planShown = ''
  function renderPlan(): void {
    const actions = last === null ? null : planActions(last), facts = JSON.stringify(actions)
    if (facts === planShown) return // a poll that changes nothing leaves the buttons alone, and what one of them just said
    planShown = facts
    if (actions === null) { clear(planPane); return }
    railTabs.setBadge('plan', actions.length > 0 ? String(actions.length) : '', actions.some(a => a.severity === 'high') ? 'danger' : undefined)
    const head = el('div', 'wb-pane-head')
    head.textContent = actions.length === 0 ? '网络健康——无待办行动' : `待办行动 ${actions.length}`
    const rows = [head]
    for (const action of actions) {
      const line = el('div', `wb-action${action.severity === 'high' ? ' wb-action-high' : ''}`)
      line.appendChild(el('span', 'wb-action-text')).textContent = action.text
      if (action.ledgerGroup !== undefined) {
        const go = el('button', 'wb-btn')
        go.type = 'button'
        go.textContent = action.ledgerLabel ?? '查看'
        go.addEventListener('click', () => openLedger(action.ledgerGroup!))
        line.appendChild(go)
      }
      if (action.brief !== undefined) {
        const btn = el('button', 'wb-btn')
        btn.type = 'button'
        btn.textContent = '复制催办'
        let timer: ReturnType<typeof setTimeout> | undefined
        btn.addEventListener('click', () => {
          void deps.copy(action.brief!).then(done => {
            btn.textContent = done ? '已复制' : '没复制成'
            clearTimeout(timer)
            timer = setTimeout(() => { btn.textContent = '复制催办' }, 1600)
          })
        })
        line.appendChild(btn)
      }
      rows.push(line)
    }
    // The draft stays where it is: a field taken out, even for a moment, loses its focus.
    if (draftForm.parentNode !== planPane) planPane.append(draftHead, draftForm)
    while (planPane.firstChild !== draftHead) planPane.firstChild!.remove()
    planPane.prepend(...rows)
  }

  // Dispatch drafting: made once.
  const draftHead = el('div', 'wb-pane-subhead')
  draftHead.textContent = '派单起草（复制后在任一会话粘贴执行）'
  const draftForm = el('div', 'wb-draft')
  const draftTarget = document.createElement('select')
  draftTarget.className = 'wb-select'
  draftTarget.setAttribute('aria-label', '选择派单目标队')
  const draftInput = document.createElement('textarea')
  draftInput.className = 'wb-textarea'
  draftInput.rows = 3
  draftInput.placeholder = '任务正文：目标、验收、期限…'
  draftInput.setAttribute('aria-label', '派单任务正文')
  const draftFoot = el('div', 'wb-draft-foot')
  const draftNote = el('span', 'wb-draft-note')
  draftNote.setAttribute('role', 'status')
  draftNote.setAttribute('aria-live', 'polite')
  const draftBtn = el('button', 'wb-btn wb-btn-primary')
  draftBtn.type = 'button'
  draftBtn.textContent = '复制任务书'
  let draftFeedbackTimer: ReturnType<typeof setTimeout> | undefined
  const setDraftNote = (text: string, tone: 'ok' | 'warn' | '' = ''): void => {
    draftNote.textContent = text
    draftNote.className = `wb-draft-note${tone !== '' ? ` is-${tone}` : ''}`
  }
  draftTarget.addEventListener('change', () => setDraftNote(''))
  draftInput.addEventListener('input', () => setDraftNote(''))
  draftBtn.addEventListener('click', () => {
    const target = draftTarget.value
    const message = draftInput.value.trim()
    if (target === '') { setDraftNote('请先选择目标队', 'warn'); draftTarget.focus(); return }
    if (message === '') { setDraftNote('请先填写任务正文', 'warn'); draftInput.focus(); return }
    void deps.copy(`a2a_route 派单 → ${target}：\n${message}`).then(done => {
      if (done) setDraftNote('已复制任务书，可粘贴到任一会话执行', 'ok')
      else setDraftNote('没复制成：请手动选中正文复制', 'warn')
      clearTimeout(draftFeedbackTimer)
      draftFeedbackTimer = setTimeout(() => { if (draftNote.classList.contains('is-ok')) setDraftNote('') }, 2500)
    })
  })
  draftFoot.append(draftNote, draftBtn)
  draftForm.appendChild(draftTarget)
  draftForm.appendChild(draftInput)
  draftForm.appendChild(draftFoot)

  function renderDraftTargets(): void {
    // #802: an open dropdown closes when its options are replaced; rebuild only when the list changed and it is not in use.
    if (document.activeElement === draftTarget) return
    const targets = new Map<string, string>()
    const state = last
    if (state !== null) {
      for (const row of state.sessions ?? []) {
        if (row.team !== undefined && row.team !== '') targets.set(row.team, `${displayName(row)}（会话队）`)
      }
      for (const row of state.canvas?.teams ?? []) targets.set(row.team, `${row.name}（canvas 队）`)
      for (const row of state.remote ?? []) targets.set(row.team, `${displayName(row)}（远端）`)
    }
    const wanted: Array<[string, string]> = [['', '选择目标队…'], ...[...targets].map(([team, label]): [string, string] => [team, `${label} · ${team}`])]
    const now = Array.from(draftTarget.options).map((o): [string, string] => [o.value, o.textContent ?? ''])
    if (JSON.stringify(now) === JSON.stringify(wanted)) return
    const previous = draftTarget.value
    clear(draftTarget)
    for (const [value, text] of wanted) {
      const opt = document.createElement('option')
      opt.value = value
      opt.textContent = text
      draftTarget.appendChild(opt)
    }
    if (previous !== '' && targets.has(previous)) draftTarget.value = previous
  }

  // ── Inspector (overlay card over the stage; bottom sheet on narrow) ──
  // gh#34 owner panel state + render (the gear toggles; the inspector hosts).
  let seatEditor: HTMLElement | undefined
  let ownerPanelOpen = false
  const recoveryOwner = deps.requestRecovery ? createReceiverRecovery(deps.requestRecovery, () => ownerPanelOpen) : undefined
  let ownerState: { seatNames: Record<string, string>; teamScope: boolean; announce: boolean; announceRestartPending: boolean } | null = null
  function renderOwnerPanel(): void {
    renderInspector()
    if (!ownerPanelOpen) return
    void deps.ownerSettingsRead?.().then(result => {
      if (!ownerPanelOpen) return
      if (result.ok !== true) { ownerState = null; renderInspector(); return }
      seatEditor = undefined
      ownerState = {
        seatNames: result.seatNames ?? {},
        teamScope: result.teamScope !== false,
        announce: result.announce === true,
        announceRestartPending: result.announceRestartPending === true,
      }
      renderInspector()
    })
  }
  function renderOwnerPanelInto(box: HTMLElement): void {
    const card = el('div', 'wb-card')
    const head = el('div', 'wb-inspector-head')
    head.appendChild(el('span', 'wb-inspector-title')).textContent = '主人设置'
    const closeBtn = el('button', 'wb-icon-btn')
    closeBtn.type = 'button'
    closeBtn.setAttribute('aria-label', '关闭主人设置')
    closeBtn.textContent = '✕'
    closeBtn.addEventListener('click', leaveOwnerPanel)
    head.appendChild(closeBtn)
    card.appendChild(head)
    if (recoveryOwner) { recoveryOwner.refresh(); card.appendChild(recoveryOwner.root) }
    if (deps.ownerSettingsRead === undefined) {
      const note = el('div', 'wb-hint')
      note.textContent = '此宿主未提供主人设置面（旧版本）——升级后可用。'
      card.appendChild(note)
      box.appendChild(card)
      return
    }
    if (ownerState === null) {
      const note = el('div', 'wb-hint')
      note.textContent = '读取中…'
      card.appendChild(note)
      box.appendChild(card)
      return
    }
    const st = ownerState
    seatEditor ??= createSeatNameEditor(last?.sessions ?? [], st.seatNames, async seatNames => {
      const result = await deps.ownerSettingsWrite?.({ seatNames })
      if (result?.ok) { st.seatNames = seatNames; return { ok: true } }
      return { ok: false, error: result?.error ?? '保存失败' }
    })
    card.appendChild(seatEditor)
    // ① 可见性开关 + 精度固化文案
    const tsHead = el('div', 'wb-side-head')
    tsHead.textContent = '团队范围（teamScope）'
    card.appendChild(tsHead)
    const tsRow = el('div', 'wb-member-row')
    const tsBtn = el('button', 'wb-member-submit')
    tsBtn.type = 'button'
    tsBtn.textContent = st.teamScope ? '已开：只能看见、只能发给同队（点击放开为全舰队）' : '已关：全舰队可见、可发（点击收窄为同队）'
    tsBtn.addEventListener('click', () => {
      void deps.ownerSettingsWrite?.({ teamScope: !st.teamScope }).then(() => renderOwnerPanel())
    })
    tsRow.appendChild(tsBtn)
    card.appendChild(tsRow)
    const tsNote = el('div', 'wb-hint')
    tsNote.textContent = '一个开关管两件事（属主 2026-11-18）：目录只显示同队，路由也只允许发给同队。关上它，两件一起放开；入网（S3）与签名校验不受影响。'
    card.appendChild(tsNote)
    // ② 发布开关（重启生效）
    const anHead = el('div', 'wb-side-head')
    anHead.textContent = '节点发布（announce）'
    card.appendChild(anHead)
    const anRow = el('div', 'wb-member-row')
    const anBtn = el('button', 'wb-member-submit')
    anBtn.type = 'button'
    anBtn.textContent = st.announce ? '已开：本节点发布签名卡（点击关闭）' : '已关：本节点不发布（点击开启——重启宿主后生效）'
    anBtn.addEventListener('click', () => {
      void deps.ownerSettingsWrite?.({ announce: !st.announce }).then(() => renderOwnerPanel())
    })
    anRow.appendChild(anBtn)
    card.appendChild(anRow)
    if (st.announceRestartPending) {
      const anNote = el('div', 'wb-hint')
      anNote.textContent = '有 announce 变更待生效：重启宿主后按新配置发布。'
      card.appendChild(anNote)
    }
    box.appendChild(card)
  }

  async function memberChange(action: 'add-member' | 'remove-member', name: string, id: string, home?: string, peer?: string): Promise<{ ok: boolean; error?: string }> {
    try {
      const result = action === 'remove-member' ? await deps.canvasOp(action, name, id)
        : home !== undefined && peer === undefined ? await deps.canvasOp(action, name, id, home)
        : await deps.canvasOp(action, name, id, home, peer)
      return typeof result === 'boolean' ? { ok: result } : { ok: result.ok === true, error: result.error }
    } catch (error) { return { ok: false, error: String(error) } }
  }

  function syncMemberRequest(name: string): void {
    if (canvasForm?.name !== name) return
    const state = memberAddRequests.get(name)
    const busy = state?.busy === true
    canvasForm.busy = busy
    for (const input of Array.from(canvasForm.form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>('input,select,button'))) input.disabled = busy
    const note = canvasForm.form.querySelector<HTMLElement>('.wb-member-result')!
    if (state) { note.setAttribute('role', state.failed ? 'alert' : 'status'); note.textContent = state.message }
  }

  function renderInspector(fromPoll = false): void {
    // A select popover, keyboard focus or pending submit must not be detached by a poll.
    const focused = document.activeElement
    // #802: a poll never rebuilds the inspector under a form control the person is using (an open dropdown would close,
    // focus would drop): the owner panel's seat editor, a team card's other forms. A click, save or close still rebuilds.
    if (fromPoll && focused instanceof HTMLElement && inspectorBody.contains(focused) && (focused.tagName === 'SELECT' || focused.tagName === 'INPUT' || focused.tagName === 'TEXTAREA')) return
    const sameTeam = selection?.kind === 'canvas' && canvasForm?.name === selection.row.name
    if (!ownerPanelOpen && sameTeam && canvasForm?.form.isConnected
      && (canvasForm.busy || (focused !== null && canvasForm.form.contains(focused)))) return
    const scroll = inspector.scrollTop
    const box = clear(inspectorBody)
    // gh#34: the owner panel owns the inspector when open (selection cards
    // yield; the gear closes it back).
    if (ownerPanelOpen) { inspector.classList.add('is-open'); renderOwnerPanelInto(box); return }
    inspector.classList.toggle('is-open', selection !== undefined)
    if (selection === undefined) return
    const sel = selection
    const card = el('div', 'wb-card')
    // 0.6.13: session/log/peer faces moved to the chat drawer; 0.6.15 took
    // the remote rows with them (their metadata rides the chat head) — the
    // inspector keeps the canvas team card.
    if (sel.kind === 'canvas') {
      // Re-resolve the team from the freshest state: membership changes here
      // must be visible on the next render even though the click-time row is
      // a stale snapshot.
      const fresh = (last?.canvas?.teams ?? []).find(t => t.name === sel.row.name)
      if (!fresh) {
        const note = el('div', 'wb-hint'); note.setAttribute('role', 'status')
        note.textContent = '该队已不在当前目录，请重新选择团队。'
        box.appendChild(note); return
      }
      textRow(card, 'Canvas 队', fresh.name)
      textRow(card, '路由队', fresh.team)
      // Keep the action before arbitrarily long member/retained-slot lists.
      const controls = el('div', 'wb-member-controls')
      card.appendChild(controls)
      const head = el('div', 'wb-side-head')
      head.textContent = `成员 · ${fresh.members.length}`
      card.appendChild(head)
      if (fresh.members.length === 0) {
        const empty = el('div', 'wb-muted')
        empty.textContent = '空队——用下方表单添加成员'
        card.appendChild(empty)
      }
      for (const member of fresh.members) {
        const row = el('div', 'wb-member-row')
        const session = (last?.sessions ?? []).find(s => s.id === member.id)
        const dot = member.cliHeld === true ? '本机持有，无需指定' : member.remote === true ? (member.cliHome === null ? '◇ 远端 · home 未确定' : '◇ 远端') : member.live === true ? '● 现场' : session !== undefined && asleep(session) ? '○ 睡着' : member.joined === true ? '○ 冷启' : '· 未入网'
        const state = row.appendChild(el('span', 'wb-member-dot'))
        state.textContent = dot + (member.provenance ? ' · 来源未确认' + (member.provenance === 'legacy-inferred' ? '（兼容推断）' : '') : '')
        state.title = session === undefined ? '' : sleepLine(session)
        const label = el('span', 'wb-member-label')
        label.textContent = member.remote === true ? member.id : (session !== undefined ? displayName(session) : member.id)
        label.title = member.cliHeld === true ? '本机持有，无需指定' : member.cliHome !== undefined ? (member.cliHome ?? 'home 未确定') : (member.team ?? member.id)
        row.appendChild(label)
        if (member.remote !== true && session?.accepting !== undefined && deps.memberAccept !== undefined) {
          const toggle = el('button', 'wb-member-submit')
          toggle.type = 'button'
          let accepting = session.accepting
          const paint = () => { toggle.textContent = accepting ? '接单开启' : '接单关闭'; toggle.setAttribute('aria-pressed', String(accepting)) }
          paint()
          toggle.title = '关闭后仅允许属主发来新工作'
          toggle.addEventListener('click', async () => {
            toggle.disabled = true
            try {
              const result = await deps.memberAccept!(session.id, !accepting)
              if (result.ok) { accepting = !accepting; paint() }
              else toggle.title = result.error ?? '保存失败'
            } catch { toggle.title = '保存失败' }
            finally { toggle.disabled = false }
          })
          row.appendChild(toggle)
        }
        const remove = el('button', 'wb-member-remove')
        remove.type = 'button'
        remove.textContent = '移除'
        remove.addEventListener('click', async () => {
          remove.disabled = true
          if (!(await memberChange('remove-member', fresh.name, member.id)).ok) remove.disabled = false
        })
        row.appendChild(remove)
        card.appendChild(row)
        if (member.cliHomeCleared === true) {
          const notice = el('div', 'wb-hint')
          notice.textContent = '本机落户已清除旧 home 钉；户口离线后也不会恢复旧钉。'
          card.appendChild(notice)
        }
        if (member.cliHome === null && member.cliHeld !== true && deps.cliHomeOptions !== undefined) {
          const key = JSON.stringify([fresh.name, member.id])
          let form = cliHomeForms.get(key)
          if (form === undefined) {
            form = createCliHomePicker(() => deps.cliHomeOptions!(fresh.name, member.id), async home => (await memberChange('add-member', fresh.name, member.id, home)).ok)
            cliHomeForms.set(key, form)
          }
          card.appendChild(form)
        }
      }
      const retained = (last?.canvas?.retainedMembers ?? []).filter(r => r.team === fresh.name)
      for (const slot of retained) {
        const row = el('div', 'wb-member-row')
        row.appendChild(el('span', 'wb-member-dot')).textContent = slot.suspended ? '已暂停 · 不参与路由' : '来源未确认 · 窗口关闭'
        row.appendChild(el('span', 'wb-member-label')).textContent = slot.member
        if (slot.suspended && deps.regulateSuspended && last?.canvas?.revision !== undefined) {
          for (const action of ['restore-suspended', 'delete-suspended'] as const) {
            const button = el('button', 'wb-member-remove'); button.type = 'button'
            button.textContent = action === 'restore-suspended' ? '显式恢复' : '删除暂停位'
            const revision = last.canvas.revision
            button.addEventListener('click', async () => {
              button.disabled = true
              const result = await deps.regulateSuspended!(action, fresh.name, slot.member, revision, slot.records)
              if (!result.ok) { button.disabled = false; button.title = result.error ?? '状态已变，请刷新后重试' }
            })
            row.appendChild(button)
          }
        }
        card.appendChild(row)
      }
      for (const slot of last?.canvas?.memberSlots ?? []) {
        if (slot.name !== fresh.name || slot.provenance !== 'unknown' || !deps.confirmMember || last?.canvas?.revision === undefined) continue
        const badge=el('div','wb-hint');badge.textContent=slot.member+' · 来源未确认'+(slot.compatibilityInference?' · 兼容推断中':'')+(slot.suspended?' · 已暂停':'');card.appendChild(badge)
        const choices: ProvenanceChoice[]=(last.sessions??[]).filter(s=>s.joined===true).map(s=>({replacement:s.id,label:displayName(s)+' — 本机完整会话'}))
        for(const remote of last.remote??[])if(remote.team.includes('/') && remote.via)choices.push({replacement:remote.team,label:displayName(remote)+' — '+remote.via,peer:remote.via})
        const revision=last.canvas.revision
        const formKey=JSON.stringify([fresh.name,slot.member,revision,slot.ownerKey,choices])
        let form=provenanceForms.get(formKey)
        if(!form){form=createMemberProvenancePicker(choices,choice=>deps.confirmMember!(fresh.name,slot.member,choice.replacement,revision,slot.ownerKey,choice.peer));provenanceForms.set(formKey,form)}
        card.appendChild(form)
      }
      // Cache draft and outcome by team; while focused or pending it stays mounted.
      if (canvasForm?.name !== fresh.name) {
        const form = el('form', 'wb-member-add')
        const pick = document.createElement('select')
        pick.className = 'wb-member-pick'
        pick.setAttribute('aria-label', '选择成员')
        const manual = document.createElement('input')
        manual.type = 'text'
        manual.className = 'wb-member-manual'
        manual.placeholder = '或输入远端句柄 zone/id8'
        manual.setAttribute('aria-label', '远端成员句柄')
        const submit = el('button', 'wb-member-submit')
        submit.type = 'submit'
        submit.textContent = '添加'
        form.appendChild(pick)
        form.appendChild(manual)
        form.appendChild(submit)
        const note = el('div', 'wb-member-result'); note.setAttribute('role', 'status'); note.setAttribute('aria-live', 'polite')
        form.appendChild(note)
        const current = { name: fresh.name, form, pick, manual, busy: false }
        form.addEventListener('submit', async ev => {
          ev.preventDefault()
          if (current.busy || memberAddRequests.get(current.name)?.busy === true) {
            note.setAttribute('role', 'status'); note.textContent = '该队仍有添加请求在途，请等待原请求结果。'; return
          }
          const handle = manual.value.trim()
          const selected = handle !== '' ? undefined : pick.selectedOptions[0]
          const id = handle !== '' ? handle : selected?.dataset.member ?? pick.value
          let requestPeer = selected?.dataset.peer
          if (id === '') return
          const latest = last?.canvas?.teams?.find(t => t.name === current.name)
          if (!latest) { note.setAttribute('role', 'alert'); note.textContent = '添加失败：该队已不在当前目录。'; return }
          if (handle === '' && selected?.dataset.remoteSource !== undefined) {
            const matches = (last?.remote ?? []).filter(remote => remoteSourceKey(remote) === selected.dataset.remoteSource)
            if (matches.length !== 1 || remoteMember(matches[0]!) !== id || remotePeer(matches[0]!.via) !== remotePeer(selected.dataset.peer)) {
              note.setAttribute('role', 'alert'); note.textContent = '添加失败：所选远端来源已变化或不可核实，请重新选择。'; return
            }
            requestPeer = matches[0]!.via // The current linked endpoint's exact spelling belongs on the wire.
          } else if (handle === '' && !last?.sessions?.some(s => s.id === id && s.joined === true)) {
            note.setAttribute('role', 'alert'); note.textContent = '添加失败：所选会话已离开目录或不再入网，请重新选择。'; return
          }
          const request = { busy: true, message: '正在添加…', failed: false }
          memberAddRequests.set(current.name, request)
          current.busy = true; submit.disabled = true; pick.disabled = true; manual.disabled = true
          note.setAttribute('role', 'status'); note.textContent = '正在添加…'
          try {
            const result = await memberChange('add-member', current.name, id, undefined, requestPeer)
            request.failed = !result.ok
            request.message = result.ok ? '添加请求已确认，成员列表以主机最新状态为准。' : '添加失败：' + (result.error ?? '主机未确认，请核对权限、成员资格或连接后再重试。')
            note.setAttribute('role', result.ok ? 'status' : 'alert')
            note.textContent = request.message
            if (result.ok) manual.value = ''
          } finally {
            request.busy = false
            current.busy = false; submit.disabled = false; pick.disabled = false; manual.disabled = false
            syncMemberRequest(current.name)
          }
        })
        // Leave focus transfer alone: a microtask remount here can swallow the native submit click.
        // The next idle poll refreshes the options and member facts.
        canvasForm = current
      }
      // Refresh the picker's options from the freshest state, preserving the
      // current choice (sessions/remote rows churn across polls).
      const pick = canvasForm.pick
      const keep = pick.value
      clear(pick)
      pick.appendChild(new Option('本机会话…', '', true, true))
      const memberIds = new Set(fresh.members.map(member => member.id))
      for (const session of last?.sessions ?? []) {
        if (session.joined !== true || memberIds.has(session.id)) continue
        pick.appendChild(new Option(`${displayName(session)} — 本机`, session.id))
      }
      let remoteLabeled = false
      const remoteCounts = new Map<string, number>()
      for (const remote of last?.remote ?? []) { const key = remoteSourceKey(remote); remoteCounts.set(key, (remoteCounts.get(key) ?? 0) + 1) }
      for (const remote of last?.remote ?? []) {
        // gh#37: only zone/id8 HANDLES are addable members — a bare zone row
        // (the peer's own team card, e.g. 'dsh') fails the backend shape
        // gate and the old picker offered it anyway: the owner clicked 远端,
        // got refused, and read the feature as broken. Rows without a '/'
        // are skipped; when the directory carries no handles at all the
        // hint explains why (unlinked peers serve the minimal card, which
        // carries no session teams) instead of offering dead options.
        if (!remote.team.includes('/')) continue
        if (memberIds.has(remote.team)) continue
        if (!remoteLabeled) {
          pick.appendChild(new Option('远端会话队（目录卡片）…', '', true, false))
          remoteLabeled = true
        }
        const member = remoteMember(remote), peer = remotePeer(remote.via), key = remoteSourceKey(remote)
        const option = new Option(`${displayName(remote)} — ${remote.memberRef ?? remote.team} — ${remote.via ?? '来源未确认'}`, key)
        option.dataset.member = member ?? remote.memberRef ?? remote.team
        option.dataset.remoteSource = key
        if (peer) option.dataset.peer = remote.via
        option.disabled = member === undefined || (remoteCounts.get(key) ?? 0) !== 1
        if (option.disabled) option.textContent += '（来源待核实）'
        pick.appendChild(option)
      }
      if (!remoteLabeled) {
        pick.appendChild(new Option('（暂无可拉入的远端会话队——见下方说明）', '', true, false))
      }
      if (keep !== '' && Array.from(pick.options).some(option => option.value === keep)) pick.value = keep
      syncMemberRequest(fresh.name)
      controls.appendChild(canvasForm.form)
      const hint = el('div', 'wb-hint')
      hint.textContent =
        '成员由人类明确分配。本机写完整会话；远端必须通过已链接主机的有效名片核实并记录完整公钥来源。最小卡、离线或第三方无法验证时保留待确认，不能手输裸句柄绕过来源校验。来源确认不恢复暂停；默认兼容窗口不自动关闭。'
      card.appendChild(hint)
      // Quick dispatch targets the canvas ROUTING team (0.6.9): local tiers
      // first, then the remote members in order — the seam's own priority.
      if (deps.dispatchQuick !== undefined) card.appendChild(dispatchCard(fresh.team))
    }
    box.appendChild(card)
    inspector.scrollTop = scroll
  }

  // ── Quick dispatch (0.6.9) ──
  // One human-typed message to a routing team, no session opened. The form
  // is cached per target team (draftForm trick) so the textarea draft and
  // the result note survive the 3s poll remount.
  function buildDispatchForm(target: string): { form: HTMLFormElement; text: HTMLTextAreaElement; note: HTMLElement } {
    const form = el('form', 'wb-dispatch-form')
    const text = document.createElement('textarea')
    text.className = 'wb-dispatch-text'
    text.placeholder = '一句话任务…（≤4000 字符，异步送达，答复显示在下面）'
    text.setAttribute('aria-label', '快派消息')
    const submit = el('button', 'wb-dispatch-submit')
    submit.type = 'submit'
    submit.textContent = '发送'
    const note = el('div', 'wb-dispatch-note')
    form.appendChild(text)
    form.appendChild(submit)
    form.appendChild(note)
    // 0.6.17 chat-UI conventions (deepseek-harness composer): Enter sends,
    // Shift+Enter is a soft newline, IME composition is never hijacked.
    text.addEventListener('keydown', ev => {
      if (ev.key !== 'Enter' || ev.shiftKey || ev.ctrlKey || ev.altKey || ev.metaKey) return
      if (ev.isComposing) return
      ev.preventDefault()
      if (!ev.repeat && !submit.disabled) form.requestSubmit() // held down it sends once, also when it is refused
    })
    form.addEventListener('submit', async ev => {
      ev.preventDefault()
      const message = text.value.trim()
      if (message === '' || submit.disabled) return
      submit.disabled = true
      note.textContent = '派发中…'
      let outcome: { ok: boolean; task_id?: string; reply?: string; error?: string }
      try {
        outcome = await (deps.dispatchQuick?.(target, message) ?? Promise.resolve({ ok: false, error: 'dispatch unavailable' }))
      } catch (error) {
        outcome = { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
      submit.disabled = false
      if (outcome.ok === true) {
        // Sent: clear the composer like every chat surface and hand the
        // caret back — the submit round-trip must not strand focus.
        text.value = ''
      }
      text.focus({ preventScroll: true })
      note.textContent = outcome.ok === true
        ? `已派发${outcome.task_id !== undefined ? ` · ${outcome.task_id}` : ''} · 答复会显示在下面`
        : `失败：${outcome.error ?? '未知原因'}`
    })
    return { form, text, note }
  }

  function dispatchCard(target: string): HTMLElement {
    const wrap = el('div', 'wb-dispatch')
    const head = el('div', 'wb-side-head')
    head.textContent = '快派'
    wrap.appendChild(head)
    const kept = dispatchForms.get(target) ?? { ...buildDispatchForm(target), sent: el('div', 'wb-chat-sent') }
    dispatchForms.set(target, kept)
    wrap.append(kept.form, kept.sent)
    chat.paintSentTo(target, kept.sent)
    return wrap
  }

  function openChat(target: ChatTarget): void {
    leaveRail() // first: closing the conversation gives the focus back to what has it now
    chat.open(target)
  }

  /** Board picks (0.6.13): resolve a node id against the latest state. */
  function openNodeChat(id: string): void {
    if (last === null) return
    const session = (last.sessions ?? []).find(row => row.id === id)
    if (session !== undefined) {
      openChat({ kind: 'session', id, title: displayName(session), sub: session.team, team: session.team, live: session.live })
      return
    }
    if (id.startsWith('peer-')) {
      const host = id.slice('peer-'.length)
      const peer = (last.peers ?? []).find(row => row.url.includes(host))
      openChat({ kind: 'peer', id, title: peer !== undefined ? peer.url : host, sub: host, url: peer?.url })
      return
    }
    const log = logRows.find(row => row.id === id)
    if (log !== undefined) openChat({ kind: 'log', id, title: `…${id.slice(-12)}`, sub: '档案' })
  }

  // ── Header ──
  // Results first (owner signal, 0.6.24): the header carries the verdict —
  // exceptions only, one pill each; a healthy host says so quietly. The
  // forensic counters that used to sit here (idempotency claims/replays)
  // read on the ledger's 取证 line instead.
  function renderHeader(): void {
    // An unknown version says nothing: hide the badge rather than print 'v?'.
    versionBadge.textContent = last?.version !== undefined ? `v${last.version}` : ''
    versionBadge.hidden = last?.version === undefined
    const box = clear(headerStats)
    if (last === null) return
    // Each pill is a way in: it opens the ledger group that holds the rows
    // behind its count.
    const alerts: Array<{ text: string; tone: 'warn' | 'danger'; title: string; group: string }> = []
    // Same definitions as the 台账 tab (wb-ledger ledgerFacts): fire-forget
    // expiries are not dead letters, receiptless rows are never stale.
    const facts = ledgerFacts(last, deps.now())
    const dead = facts.deadLetters.length
    if (dead > 0) alerts.push({ text: `死信 ${dead}`, tone: 'danger', title: '超过 24h TTL 仍未结算的任务（unconsumed），需在台账清账', group: '死信' })
    const stale = facts.stale.length
    if (stale > 0) alerts.push({ text: `陈旧 ${stale}`, tone: 'warn', title: '我方派发、要回执、已等待 ≥1h 仍未回执（可催办；免回执行不算）', group: '陈旧' })
    const owed = facts.owedOverdue.length
    if (owed > 0) alerts.push({ text: `欠回执 ${owed}`, tone: 'warn', title: '对方投递给本机、已等待本机回执超过 1 小时', group: '待本机回执' })
    const conflicts = last.idempotency?.conflicts ?? 0
    if (conflicts > 0) alerts.push({ text: `幂等冲突 ${conflicts}`, tone: 'danger', title: '同一幂等键对应了不同载荷，需人工核查', group: '取证' })
    if (alerts.length === 0) {
      box.appendChild(el('span', 'wb-header-ok')).textContent = '● 无异常'
      return
    }
    for (const a of alerts) {
      const pill = el('button', `wb-alert wb-alert-${a.tone}`)
      pill.type = 'button'
      pill.textContent = a.text
      pill.title = `${a.title}（点击查看）`
      pill.addEventListener('click', () => openLedger(a.group))
      box.appendChild(pill)
    }
  }

  /** Open the ledger group behind a header pill. With the board up the panes
   *  are rail tabs (on a narrow screen the rail slides in first); without it
   *  they sit on the stage. The group (or the 取证 fold) scrolls into view. */
  function openLedger(group: string): void {
    const pane = dataPanes.find(([k]) => k === 'ledger')![1]
    if (mode === 'canvas') {
      const fromRail = rail.contains(document.activeElement) // on a tab that goes out of sight now
      setRailOpen(true)
      railTabs.select('ledger', { focus: fromRail || isDrawer() })
    }
    const target = group === '取证' ? pane.querySelector<HTMLDetailsElement>('details.wb-led-forensics')
      : Array.from(pane.querySelectorAll<HTMLElement>('.wb-led-group')).find(g => g.dataset.group === group) ?? null
    if (target === null) return
    if (target instanceof HTMLDetailsElement) target.open = true
    target.scrollIntoView?.({ block: 'start', behavior: 'smooth' })
  }

  function update(state: StateBody | null): void {
    const unknown = new Set((state?.canvas?.teams ?? []).flatMap(team => team.members.filter(member => member.cliHome === null && member.cliHeld !== true).map(member => JSON.stringify([team.name, member.id]))))
    for (const key of cliHomeForms.keys()) if (!unknown.has(key)) cliHomeForms.delete(key)
    const slots=state?.canvas?.memberSlots??[]
    for(const key of provenanceForms.keys()){const [name,member,revision]=JSON.parse(key) as [string,string,number];if(revision!==state?.canvas?.revision||!slots.some(slot=>slot.name===name&&slot.member===member&&slot.provenance==='unknown'))provenanceForms.delete(key)}
    last = state
    // 0.6.12: refresh the readable-log list opportunistically (single flight;
    // the sidebar re-renders when rows land, mid-poll remount is idempotent).
    if (deps.sessionLogList !== undefined && !logRowsBusy) {
      logRowsBusy = true
      deps.sessionLogList().then(result => {
        logRows = result.ok && result.sessions !== undefined ? result.sessions : []
        logTotal = result.ok ? result.count : undefined
      }).catch(() => {}).finally(() => {
        logRowsBusy = false
        renderSidebar()
      })
    }
    renderHeader()
    renderSidebar()
    renderDraftTargets()
    renderHosts()
    renderLedger()
    // The open chat drawer refreshes in place (head + receipt statuses); its
    // thread and composer are never rebuilt by the poll.
    chat.update(state)
    for (const [team, { sent }] of dispatchForms) chat.paintSentTo(team, sent)
    renderActivity()
    renderPlan()
    renderInspector(true)
    if (terminals?.root.parentElement === hostsPane) void terminals.refresh()
    // Mode is availability-derived every poll: canvas face down → data mode,
    // the board deactivates and the panes return to the stage stack.
    syncMode()
  }

  function selectTab(key: WorkbenchTab): void {
    if (key === 'board') {
      syncMode()
      return
    }
    const wasSelected = railTabs.selected() === key
    railTabs.select(key)
    if (key === 'hosts' && wasSelected) void refreshHostPairings()
  }

  function updateSuperagent(state: SaState | null): void {
    if (superagentPane === undefined) return
    teamOn = state !== null
    if (teamOn) terminals?.root.remove()
    else if (terminals?.root.parentElement === null) hostsList.after(terminals.root)
    const out = superagentPane.update(state, last?.sessions ?? [], deps.now())
    railTabs.setBadge('team', out.badge, out.tone)
    placePanes(mode)
  }

  function dispose(): void {
    if (recoveryDisposed) return
    recoveryDisposed = true
    window.removeEventListener('resize', onRecoveryResize)
    document.removeEventListener('keydown', onShellKeyDown)
    superagentPane?.setRecoveryVisible(false)
    recoveryOwner?.invalidate()
  }
  update(null)
  if (railTabs.selected() === 'hosts') void refreshHostPairings()
  return { root, update, updateSuperagent, refreshHostPairings, mode: () => mode, selectTab, openNodeChat, dispose, openDecision: (cardId: string) => { if (superagentPane === undefined) return; selectTab('team'); superagentPane.focusDecision(cardId) } }
}
