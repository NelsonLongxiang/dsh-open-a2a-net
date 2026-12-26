/**
 * The A2A workbench boot: fetches /__dsh_a2a/state on a poll, feeds the
 * merged workbench (the 2D planning board as the stage + directory/ledger/
 * activity/plan rail, 0.6.2) and keeps the fault discipline
 * (a fetch failure must never masquerade as an empty fleet — the badge is
 * the honesty surface).
 * @module nexus-stage/main
 */
import { createScopeHintsChip, parseScopeHints, type ScopeHintsChip } from './scope-hints-chip'
import { createFaultReporter } from './fault'
import { createWorkbench, pressOnce, type StateBody } from './workbench'
import type { OwnerFace } from './wb-host-pairings'
import type { SaState } from './wb-superagent'
import { decisionLink } from './wb-decisions'
import { pairingLink } from './wb-pairings'
import { recoveryOwnerResponse } from './request-recovery-panel'
import { createTeamRoleDecorator, type SaMembersView } from './planning-team-roles'
import type { UnloadedSession } from './planning-types'
import { createPlanningView } from './planning-view'
import { createSaveLoop, type LampState } from './layout-wire'
import { createCanvasWire } from './canvas-wire'
import { type CanvasAction } from './canvas-ops'
import './workbench.css'

const app = document.getElementById('app')!

// gh#9 §10: the host injects the control-plane key into the shell when
// apiKey is configured — stamp it on every /__dsh_a2a write so the GUI
// survives a keyed host (same-origin disclosure only, see the serve site).
// gh#40: a REMOTE face (LAN-bound test host, tunnel) serves the shell
// WITHOUT the injected key by design — the credential must not leak to any
// network fetcher. The operator still needs the panel there, so the key
// can be typed once: sessionStorage is browser-local (never transmitted in
// the page), stamped on the same X-API-Key header thereafter.
const storedKey = (() => { try { return window.sessionStorage.getItem('dsh_a2a_key') ?? '' } catch { return '' } })()
const CONTROL_KEY = (window as unknown as { __DSH_A2A_KEY__?: string }).__DSH_A2A_KEY__ ?? storedKey
const controlFetch = (path: string, init: RequestInit = {}): Promise<Response> =>
  fetch(path, { ...init, headers: { ...(init.headers as Record<string, string> | undefined ?? {}), ...(CONTROL_KEY !== '' ? { 'X-API-Key': CONTROL_KEY } : {}) } }).catch(noAnswer)

/** The JSON of an answer. What stands in front of the host (a proxy, a login) may answer with a page of its own. */
const answerOf = <T>(res: Response): Promise<T> => (res.json() as Promise<T>).catch((err: unknown) => noAnswer(err, res.status))

/** Why there is no answer, in words for the person at the page: shown as they are, without the name of an error's kind. */
function noAnswer(err: unknown, status = 0): never {
  const kind = (err as Error | undefined)?.name
  throw Object.assign(new Error(kind === 'TimeoutError' ? `宿主 ${ANSWER_WITHIN_S} 秒没有回应`
    : kind === 'SyntaxError' ? `答复读不出来（HTTP ${status}）` : '连不上宿主：它停了，或者网络断了'), { name: '' })
}

/** A face of this host that answers its browser owner only. */
const ownerFace = (path: string): OwnerFace => ({
  async read() {
    try {
      const res = await controlFetch(path, { cache: 'no-store' })
      try { return { status: res.status, body: await res.json() as Record<string, unknown> } } catch { return { status: res.status, body: {} } }
    } catch {
      return { status: 0, body: { ok: false, error: '主机不可达，请确认本机服务已启动' } }
    }
  },
  async act(body) {
    try {
      const res = await controlFetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      let parsed: Record<string, unknown>
      try { parsed = await res.json() as Record<string, unknown> } catch { parsed = { ok: false, error: `HTTP ${res.status}` } }
      // The peers this host tracks change with a pairing.
      if (res.ok && parsed.ok === true && (body.action === 'accept' || body.action === 'revoke' || body.action === 'unpair')) void poll()
      return { status: res.status, body: parsed }
    } catch {
      return { status: 0, body: { ok: false, error: '主机不可达，操作未确认，请刷新核对' } }
    }
  },
})

const ANSWER_WITHIN_S = 20

/**
 * Sign in at this host, and come back to that pairing: every way of signing in ends on the host's own page, where this plugin's part finds the note
 * (src/client/back-to-workbench.ts).
 */
function signIn(id: string): void {
  try { window.sessionStorage.setItem('dsh_a2a_back', JSON.stringify({ id, until: Date.now() + 10 * 60_000 })) } catch { return } // blocked site data: nobody can sign in either
  window.location.assign('/')
}
/** What this address leads to: something that waits for the owner's press. A browser the host does not take for its owner signs in first, once. */
let linkedPairing = pairingLink(window.location.search)
/** With what it leads to, which leaves the address bar further down. */
const openedAt = window.location.href
const leaves = (async (at): Promise<boolean> => {
  if (at === undefined || at.back) return false
  const res = await controlFetch('/__dsh_a2a/owner-delegates', { cache: 'no-store' })
  const owner = res.ok ? (await res.json() as { owner?: unknown }).owner !== false : res.status !== 401 && res.status !== 403
  if (!owner) signIn(at.id)
  return !owner
})(linkedPairing).catch(() => false)

// gh#40: key-entry affordance — mounts BEFORE the panel when the shell came
// keyless (remote face) and the control plane answers 401. One input, one
// submit; the stored key survives until the tab closes.
if (CONTROL_KEY === '') {
  void leaves.then(gone => gone ? undefined : controlFetch('/__dsh_a2a/owner-settings')).then(res => {
    if (res?.status !== 401) return
    const gate = document.createElement('div')
    gate.className = 'nexus-keygate'
    gate.setAttribute('role', 'dialog')
    gate.setAttribute('aria-modal', 'true')
    gate.setAttribute('aria-label', '控制密钥验证')
    const card = document.createElement('div')
    card.className = 'nexus-keygate-card'
    const label = document.createElement('div')
    label.className = 'nexus-keygate-title'
    label.textContent = '此面板经远程面打开（密钥不随页面下发）——输入控制密钥'
    const input = document.createElement('input')
    input.className = 'wb-search nexus-keygate-input'
    input.type = 'password'
    input.placeholder = 'X-API-Key'
    input.setAttribute('aria-label', '控制密钥')
    const submit = document.createElement('button')
    submit.className = 'wb-btn wb-btn-primary nexus-keygate-submit'
    submit.type = 'button'
    submit.textContent = '进入面板'
    const err = document.createElement('div')
    err.className = 'nexus-keygate-err'
    err.setAttribute('role', 'alert')
    const wrong = (text: string): void => { err.textContent = text; input.focus(); input.select() }
    let asked = false
    const tryKey = (): void => {
      const v = input.value.trim()
      if (asked) return
      if (v === '') { wrong('先输入控制密钥'); return }
      asked = true; submit.textContent = '正在核对…'; err.textContent = ''
      void fetch('/__dsh_a2a/owner-settings', { headers: { 'X-API-Key': v }, signal: AbortSignal.timeout(ANSWER_WITHIN_S * 1000) }).then(r => {
        if (!r.ok) { wrong(r.status === 401 ? '密钥不对，再试一次' : `宿主没能核对（HTTP ${String(r.status)}），稍后再试`); return }
        try { window.sessionStorage.setItem('dsh_a2a_key', v) } catch { /* blocked site data: keep in-page */ }
        try { window.history.replaceState(null, '', openedAt) } catch { /* it opens without going to a row */ }
        window.location.reload()
      }, () => { wrong('连不上宿主，稍后再试') }).finally(() => { asked = false; submit.textContent = '进入面板' })
    }
    submit.addEventListener('click', tryKey)
    input.addEventListener('input', () => { err.textContent = '' })
    input.addEventListener('keydown', ev => { if (ev.key === 'Enter') tryKey() })
    pressOnce(gate)
    card.append(label, input, submit, err)
    gate.append(card)
    document.body.appendChild(gate)
    app.inert = true // what lies behind it takes no Tab; the right key loads the page anew
    input.focus()
  })
}

const faultBadge = document.createElement('div')
faultBadge.className = 'nexus-fault'
faultBadge.setAttribute('role', 'alert')
app.appendChild(faultBadge)
const { fault, clear: clearFault } = createFaultReporter(
  {
    show(message) {
      if (faultBadge.textContent !== message) faultBadge.textContent = message // written anew, it is read out again: every poll that fails comes here
      faultBadge.style.display = 'block'
    },
    hide() {
      faultBadge.style.display = 'none'
      faultBadge.textContent = '' // the same words are news again the next time
    },
  },
  message => console.error(message),
)

// ─── Spatial planning board (restored 0.6.1; wiring from the pre-0.6.0 stage) ───
// 0.6.13: board node picks forward to the workbench chat drawer. The bench
// is created later (it embeds the board), so the dep is a late-bound slot.
let openNodeChat: ((id: string) => void) | undefined
// Per-device viewport memory: browser-local, one slot per screen bucket.
// Storage can be absent or throw (private windows, blocked site data) —
// every access is guarded and the board falls back to the host/fit path.
const VIEWPORT_KEY = 'dsh-a2a.viewport.'
const viewportStore = {
  get(bucket: string): unknown {
    try {
      const raw = window.localStorage.getItem(VIEWPORT_KEY + bucket)
      return raw === null ? undefined : JSON.parse(raw)
    } catch {
      return undefined
    }
  },
  set(bucket: string, vp: { x: number; y: number; scale: number }): void {
    try {
      window.localStorage.setItem(VIEWPORT_KEY + bucket, JSON.stringify({ x: vp.x, y: vp.y, scale: vp.scale }))
    } catch { /* presentation memory only */ }
  },
}

// Design v5 (D6): the planning view marks the superagent team's canvas and its roles; the 团队 poll feeds it.
const teamRoles = createTeamRoleDecorator()
const planning = createPlanningView({
  decorate: (frames, nodes) => teamRoles.decorate(frames, nodes),
  viewportStore,
  onDirty: () => saveLoop.markDirty(),
  onLampClick: () => saveLoop.retry(),
  onNodePick: (id) => { openNodeChat?.(id) },
  unloadedSessions: async () => {
    const r = await controlFetch('/__dsh_a2a/join', { cache: 'no-store' })
    if (!r.ok) throw new Error(`HTTP ${String(r.status)}`)
    return (await r.json() as { sessions: UnloadedSession[] }).sessions
  },
  onCanvasAction: async (a) => {
    const ok = await runCanvasAction(a)
    // Settled: converge on truth either way — success absorbs the host's
    // rich state; failure re-pulls so the rollback matches reality.
    settledActions += 1
    void poll()
    return ok
  },
  // #650: 组成 root 团队 writes through the owner's canvas and superagent-teams routes; the next poll shows the result.
  compose: {
    async call(path, body) {
      const res = await controlFetch(path, body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      const parsed: unknown = await res.json().catch(() => undefined)
      if (body !== undefined) void poll()
      return { status: res.status, body: parsed }
    },
  },
})

const saveLoop = createSaveLoop({
  snapshot: () => planning.snapshotDoc(),
  send: (doc, opts) => controlFetch('/__dsh_a2a/canvas-layout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'save', layout: doc }),
    cache: 'no-store',
    keepalive: opts.keepalive,
  }).then(r => answerOf<{ ok: boolean; layout?: unknown; error?: string }>(r)),
  schedule: (fn, ms) => { const t = setTimeout(fn, ms); return () => { clearTimeout(t) } },
  now: Date.now,
  onLamp: (state) => {
    lampState = state
    const now = new Date()
    const hhmm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0')
    planning.setLamp(state, hhmm)
  },
  onAdopt: (normalized) => { planning.adoptExternalLayout(normalized) },
  onHttpError: (message) => fault(message),
})
window.addEventListener('pagehide', () => saveLoop.flush())

const canvasWire = createCanvasWire({
  send: async (body) => {
    const r = await controlFetch('/__dsh_a2a/canvas', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
    })
    return { status: r.status, body: await answerOf<{ ok?: boolean; error?: string }>(r) }
  },
  onNotice: (kind, text) => planning.notice(kind, text),
})

/** One relayed op on a REMOTE peer's team. THIS host signs the envelope
 *  and forwards; the peer's link gate authorizes the write. */
async function fleetOp(peer: string, op: 'add-member' | 'remove-member' | 'remove', name: string, id?: string): Promise<boolean> {
  const r = await controlFetch('/__dsh_a2a/fleet-canvas-op', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ peer, op, name, ...(id !== undefined ? { id } : {}) }),
    cache: 'no-store',
  }).catch(() => undefined)
  const body = r !== undefined ? await r.json().catch(() => undefined) : undefined
  if (body?.ok === true && op === 'remove' && body.removed === false) planning.notice('info', `属主那边已没有「${name}」，无需解散`)
  if (body?.ok === true) return true
  // Say WHY the peer refused (not linked, untrusted origin, unknown member…), not just that it did.
  planning.notice('error', `跨主机团队操作失败：${String(body?.error ?? '对端无响应')}`)
  return false
}

function runCanvasAction(a: CanvasAction): Promise<boolean> {
  // gh#41: a remote-frame drop forks to the fleet relay; so does dissolving
  // a mirror frame (single owner + mirror: the owner's store is the truth).
  if ((a.type === 'add-member' || a.type === 'remove-member') && a.fleetPeer !== undefined) {
    const peer = a.fleetPeer
    return (async () => {
      for (const id of a.ids) if (!(await fleetOp(peer, a.type, a.team, id))) return false
      return true
    })()
  }
  if (a.type === 'remove-team' && a.fleetPeer !== undefined) return fleetOp(a.fleetPeer, 'remove', a.name)
  switch (a.type) {
    case 'create-team': return canvasWire.createTeam(a.name, a.ids, a.created)
    case 'add-member': return canvasWire.addMembers(a.team, a.ids)
    case 'remove-member': return canvasWire.removeMembers(a.team, a.ids)
    case 'remove-team': return canvasWire.removeTeam(a.name)
    case 'set-root': return canvasWire.setRoot(a.name, a.root)
    case 'set-team-slots': return canvasWire.setTeamSlots(a.name, a.team, a.slots)
    case 'reorder': return canvasWire.runRosterOps(a.team, a.ops)
    case 'join-network':
    case 'leave-network': return postNetworkJoin(a.type === 'join-network' ? 'join' : 'leave', a.id)
  }
}

/** Production feedback 2026-11-14: the 协作提示 chip rides the toolbar right after 未入网 (mounted once, on first poll). */
let scopeHintsChip: ScopeHintsChip | undefined
function mountScopeHints(): ScopeHintsChip {
  if (scopeHintsChip !== undefined) return scopeHintsChip
  scopeHintsChip = createScopeHintsChip({
    addMember: (canvas, ref) => canvasWire.addMembers(canvas, [ref]),
    joinNetwork: id => postNetworkJoin('join', id),
    notice: (kind, text) => planning.notice(kind, text),
  })
  const net = document.querySelector('#dsh-plan .p-netbtn')
  if (net !== null) net.after(scopeHintsChip.el)
  return scopeHintsChip
}

/** Network join/leave for one session (the panel-slim migration: this
 *  affordance lives on the planning view's node list). */
async function postNetworkJoin(action: 'join' | 'leave', id: string): Promise<boolean> {
  const r = await controlFetch(`/__dsh_a2a/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id }),
    cache: 'no-store',
  }).catch(() => undefined)
  return r !== undefined && r.ok
}

let lampState: LampState = 'idle'
// The nodes face reports effective scoped assemblies; a mounted registration alone does not prove visibility.
let nodePromptMissing = new Set<string>()
let nodePromptCheckedAt = 0
let canvasFace = false
let lastLayoutJson: string | undefined
/** True once any layout answer (saved doc or an explicit null) has been
 * seen; the board build waits for that answer on the very first poll. */
let layoutSeen = false

/** Fetch the persisted layout; throws on transport failure so the poll can
 * hold the board build instead of silently building on ring seats. */
async function fetchLayout(): Promise<unknown> {
  const res = await ask('/__dsh_a2a/canvas-layout')
  if (!res.ok) throw new Error(`/__dsh_a2a/canvas-layout ${res.status}`)
  return (await answerOf<{ layout?: unknown }>(res)).layout ?? null
}

/** The team the 团队 tab shows; '' is the instance's primary team. Kept across reloads per viewer (guarded). */
const TEAM_KEY = 'dsh-a2a.superagent.team'
let selectedTeam = (() => { try { return window.localStorage.getItem(TEAM_KEY) ?? '' } catch { return '' } })()
let teamGeneration = 0
function rememberTeam(id: string): void {
  teamGeneration++
  selectedTeam = id
  try { if (id === '') window.localStorage.removeItem(TEAM_KEY); else window.localStorage.setItem(TEAM_KEY, id) } catch { /* convenience only */ }
}

// ─── The workbench ───
const bench = createWorkbench({
  memberAccept: async (id, accepting) => {
    const res = await controlFetch('/__dsh_a2a/user/member/accept', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, action: accepting ? 'on' : 'off' }),
    })
    const result = await res.json().catch(() => undefined) as { ok?: boolean; error?: string } | undefined
    const ok = res.ok && result?.ok === true
    if (ok) void poll()
    return { ok, error: result?.error ?? `HTTP ${res.status}` }
  },
  now: () => Date.now(),
  // superagent v4 PR-E: the 团队 tab writes through the owner control face.
  superagent: {
    async act(body) {
      const res = await controlFetch('/__dsh_a2a/superagent', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, teamId: typeof body.teamId === 'string' ? body.teamId : selectedTeam }) })
      if (String(body.action).startsWith('outbound-narrow-')) return recoveryOwnerResponse(res)
      try { return await res.json() as Record<string, unknown> } catch { return { ok: false, error: `HTTP ${res.status}` } }
    },
    refresh() { void pollSuperagent() },
    async scoreDeliverable(body) {
      const res = await controlFetch('/__dsh_a2a/superagent/deliverables', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      try { return await res.json() as Record<string, unknown> } catch { return { ok: false, error: '评分结果未确认，请刷新核对' } }
    },
    async search(query) {
      const res = await controlFetch(`/__dsh_a2a/superagent?search=${encodeURIComponent(query)}${selectedTeam !== '' ? `&teamId=${encodeURIComponent(selectedTeam)}` : ''}`, { cache: 'no-store' })
      try { return await res.json() as Record<string, unknown> } catch { return { ok: false, error: `HTTP ${res.status}` } }
    },
    // #931 5f: the owner's assistant scope; the host answers the owner's browser only.
    assistantScope: {
      async read() {
        const res = await controlFetch(`/__dsh_a2a/superagent/assistant-scope${selectedTeam !== '' ? `?teamId=${encodeURIComponent(selectedTeam)}` : ''}`, { cache: 'no-store' })
        try { return { status: res.status, body: await res.json() as Record<string, unknown> } } catch { return { status: res.status, body: {} } }
      },
    },
    // #931 R2c: this team's a2a_user calls; the host lists only the team asked for.
    assistantCalls: {
      async read() {
        const res = await controlFetch(`/__dsh_a2a/superagent/assistant-calls${selectedTeam !== '' ? `?teamId=${encodeURIComponent(selectedTeam)}` : ''}`, { cache: 'no-store' })
        try { return await res.json() as Record<string, unknown> } catch { return { ok: false } }
      },
    },
    async models() {
      const res = await controlFetch('/__dsh_a2a/superagent/models', { cache: 'no-store' })
      try { return await res.json() as Record<string, unknown> } catch { return { ok: false } }
    },
    selectTeam(id) { rememberTeam(id); void pollSuperagent() },
    // #933: terminal pairings, allowed or refused through the owner-delegate face (the host requires the owner's own login).
    pairings: {
      async list() {
        const res = await controlFetch('/__dsh_a2a/owner-delegates', { cache: 'no-store' })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return await res.json() as Record<string, unknown>
      },
      signIn,
      async act(body) {
        const res = await controlFetch('/__dsh_a2a/owner-delegates', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        try { return { status: res.status, body: await res.json() as Record<string, unknown> } } catch { return { status: res.status, body: { ok: false, error: `HTTP ${res.status}` } } }
      },
    },
    // T8: the decision cards, decided through the owner control face; whether the person is the owner is the host's call.
    decisions: {
      async list() {
        const res = await controlFetch('/__dsh_a2a/superagent/decisions', { cache: 'no-store' })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return await res.json() as Record<string, unknown>
      },
      async decide(body) {
        const res = await controlFetch('/__dsh_a2a/superagent/decisions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        try { return { status: res.status, body: await res.json() as Record<string, unknown> } } catch { return { status: res.status, body: { ok: false, error: `HTTP ${res.status}` } } }
      },
      // C8: the owner's file for a decision, staged on this host and granted to the team's canvas (as the right bar does).
      async stage(file, address) {
        try {
          // The staging route takes the control credential only and records the grant under the operator `control`; it reads
          // no `by` parameter. Whether the person is the owner is judged when the decision is made (browser owner proof).
          const res = await controlFetch(`/__dsh_a2a/blob?to=${encodeURIComponent(address)}&name=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file })
          const out = await res.json() as { ok?: unknown; ref?: unknown; error?: unknown }
          return res.ok && out.ok === true && typeof out.ref === 'string' ? { ref: out.ref } : { refused: typeof out.error === 'string' ? out.error : `HTTP ${res.status}` }
        } catch (error) { return { refused: String(error) } }
      },
      async file(href) {
        const res = await controlFetch(href, { cache: 'no-store' })
        if (res.ok) return await res.blob()
        try { const out = await res.json() as { error?: unknown }; return typeof out.error === 'string' ? out.error : `HTTP ${res.status}` } catch { return `HTTP ${res.status}` }
      },
    },
    async addTeam(canvas, router) {
      const res = await controlFetch('/__dsh_a2a/superagent/teams', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ canvas, router }) })
      try { return await res.json() as Record<string, unknown> } catch { return { ok: false, error: `HTTP ${res.status}` } }
    },
  },
  // #838 S2e: the browser owner's host-pairing panel; the host refuses anybody else.
  hostPairings: { ...ownerFace('/__dsh_a2a/pair'), relayGrants: ownerFace('/__dsh_a2a/relay-grants'), settings: ownerFace('/__dsh_a2a/owner-settings') },
  async requestRecovery(body) {
    const res = await controlFetch('/__dsh_a2a/request-recovery', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    return recoveryOwnerResponse(res)
  },
  // gh#34: the owner three-key panel rides the control face.
  async ownerSettingsRead() {
    try {
      return await answerOf(await controlFetch('/__dsh_a2a/owner-settings'))
    } catch (error) {
      return { ok: false, error: String(error) }
    }
  },
  async ownerSettingsWrite(changes) {
    try {
      const res = await controlFetch('/__dsh_a2a/owner-settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(changes),
      })
      return await answerOf(res)
    } catch (error) {
      return { ok: false, error: String(error) }
    }
  },
  async abandon(taskId, reason) {
    try {
      const res = await controlFetch('/__dsh_a2a/tasks/abandon', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ task_id: taskId, reason }),
      })
      return res.ok
    } catch {
      return false
    }
  },
  async copy(text) {
    try { await navigator.clipboard.writeText(text); return true } catch { /* the older way below */ }
    // A page opened over plain http, other than on localhost, has no clipboard interface: there a selected field is copied.
    const at = document.activeElement, field = document.createElement('textarea')
    field.value = text
    field.style.cssText = 'position:fixed;opacity:0'
    document.body.append(field)
    field.select()
    try { return document.execCommand('copy') } catch { return false } finally {
      field.remove() // it may hold an invite
      if (at instanceof HTMLElement) at.focus()
    }
  },
  // 0.6.10: the ↗ jump affordances (0.6.7 L1 broadcast / 0.6.8 L2 deep
  // link) are REMOVED by ruling — 禁止任何跳转，全部使用响应式布局.
  // The only reach primitive is the inline 快派 form: it works for local
  // session teams, canvas teams and remote rows alike, and never leaves
  // this page.
  async cliHomeOptions(name, id) {
    try {
      const res = await controlFetch('/__dsh_a2a/canvas', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'cli-home-options', name, id }) })
      const body = await answerOf<{ ok: boolean; homes?: string[]; unreadable?: number; held?: boolean; error?: string }>(res)
      return { ...body, ok: res.ok && body.ok === true }
    } catch (error) { return { ok: false, error: String(error) } }
  },
  async confirmMember(name, id, replacement, revision, expectedOwner, peer) {
    try {
      const response=await controlFetch('/__dsh_a2a/canvas',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'confirm-member',name,id,replacement,revision,expectedOwner,...(peer?{peer}:{})})})
      const body=await answerOf<{ok?:boolean;error?:string}>(response)
      return {ok:response.ok&&body.ok===true,error:body.error}
    }catch(error){return{ok:false,error:String(error)}}
  },
  async regulateSuspended(action, name, id, revision, expected) {
    try {
      const response = await controlFetch('/__dsh_a2a/canvas', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, name, id, revision, expected }) })
      const body = await answerOf<{ ok?: boolean; error?: string }>(response)
      return { ok: response.ok && body.ok === true, error: body.error }
    } catch (error) { return { ok: false, error: String(error) } }
  },
  async canvasOp(action, name, id, home, peer) {
    // Same control route the planning board's wire uses; the inspector's
    // member writes are one id at a time, so no serial fan-out needed.
    try {
      const res = await controlFetch('/__dsh_a2a/canvas', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, name, id, ...(home === undefined ? {} : { home }), ...(peer === undefined ? {} : { peer }) }),
      })
      const body = await res.json().catch(() => undefined) as { ok?: boolean; error?: string } | undefined
      if (res.ok && body?.ok === true) { void poll(); return { ok: true } }
      const error = typeof body?.error === 'string' ? body.error : res.ok ? '主机未确认操作结果，请刷新核对成员列表。' : `HTTP ${res.status}`
      planning.notice('error', `成员操作失败：${error}`)
      return { ok: false, error }
    } catch (failure) {
      const error = String(failure)
      planning.notice('error', `成员操作失败：${error}`)
      return { ok: false, error }
    }
  },
  async dispatchQuick(team, message) {
    // Quick dispatch (0.6.9): host-face POST; the trunk answers with the
    // canonical route shape ({ok, task_id, task_status, team, ...} on
    // delivery) or {ok:false, error}.
    try {
      const res = await controlFetch('/__dsh_a2a/dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ team, message }),
      })
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; task_id?: string; reply?: string; error?: string }
      return {
        ok: res.ok && body.ok === true,
        task_id: body.task_id,
        reply: body.reply,
        error: body.error ?? `HTTP ${res.status}`,
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  },
  async sessionLog(id) {
    // Inline transcript (0.6.11): read-only tail of a local session's own
    // log from the host control face. Caps live server-side.
    try {
      const res = await controlFetch(`/__dsh_a2a/session-log?id=${encodeURIComponent(id)}`)
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; messages?: Array<{ role: string; text: string }>; error?: string }
      // 0.6.16: error stays undefined on success — an unconditional
      // `body.error ?? HTTP ${status}` painted "HTTP 200" on listing-shaped
      // successes that lacked a messages field.
      return { ok: res.ok && body.ok === true, messages: body.messages, error: body.error ?? (res.ok ? undefined : `HTTP ${res.status}`) }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  },
  async sessionLogList() {
    // 0.6.12: host-scope readable-log listing — archived and never-joined
    // sessions included; the network directory is not the reading gate.
    try {
      const res = await controlFetch('/__dsh_a2a/session-log')
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; sessions?: Array<{ id: string; mtimeMs: number; sizeBytes: number }>; count?: number; error?: string }
      // count: how many logs the host holds — the list face caps at 50, so the
      // directory can say it is showing 50 of N instead of silently truncating.
      return { ok: res.ok && body.ok === true, sessions: body.sessions, count: typeof body.count === 'number' ? body.count : undefined, error: body.error ?? (res.ok ? undefined : `HTTP ${res.status}`) }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  },
  async remoteSessionLog(query) {
    // 0.6.15: proxy read of a remote host's /a2a/log — by tracked peer url or
    // by team handle (directory-resolved). The proxy is the only reader; the
    // browser never dials the peer directly.
    try {
      const params = new URLSearchParams()
      if (query.team !== undefined) params.set('team', query.team)
      if (query.peer !== undefined) params.set('peer', query.peer)
      if (query.id !== undefined) params.set('id', query.id)
      if (query.limit !== undefined) params.set('limit', String(query.limit))
      const res = await controlFetch(`/__dsh_a2a/remote-session-log?${params.toString()}`)
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        messages?: Array<{ role: string; text: string }>
        sessions?: Array<{ id: string; mtimeMs: number; sizeBytes: number }>
        error?: string
        via?: string
      }
      return { ok: res.ok && body.ok === true, messages: body.messages, sessions: body.sessions, error: body.error ?? (res.ok ? undefined : `HTTP ${res.status}`), via: body.via }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  },
  board: {
    root: planning.root,
    activate: () => planning.activate(),
    deactivate: () => planning.deactivate(),
    available: () => canvasFace,
  },
})
app.appendChild(bench.root)
void bench.refreshHostPairings()
// 0.6.13: board node picks now resolve against the live bench state.
openNodeChat = (id) => { bench.openNodeChat(id) }

// Legacy entry compatibility: the old stage link ?mode=plan converges on the
// board stage — in the merged shell canvas mode is already the default while
// the host serves the canvas face, so this only guards the first poll.
if (new URLSearchParams(window.location.search).get('mode') === 'plan') {
  const tryBoard = window.setInterval(() => {
    if (canvasFace) {
      bench.selectTab('board')
      window.clearInterval(tryBoard)
    }
  }, 300)
  window.setTimeout(() => window.clearInterval(tryBoard), 30_000)
}

// T8 deep link (the market's decide_at): ?tab=team&view=decisions&card=<id>. Read once, only these three, the id checked
// against the card id rule; the parameters leave the address bar so a reload does not jump again. Opened once the 团队
// tab exists (the first superagent poll that answers).
let linkedCard = decisionLink(window.location.search)
if (linkedCard !== undefined || linkedPairing !== undefined) {
  const kept = new URLSearchParams(window.location.search)
  for (const name of ['tab', 'view', 'card', 'pairing', 'back']) kept.delete(name)
  const rest = kept.toString()
  try { window.history.replaceState(window.history.state, '', `${window.location.pathname}${rest !== '' ? `?${rest}` : ''}${window.location.hash}`) } catch { /* the jump still happens */ }
}

/** GET /__dsh_a2a/superagent: 404 (no superagent on this host) or a failure hides the 团队 tab; single flight. */
let superagentBusy = false
/** When this host last said it has no superagent: that changes only when the host starts again, so it is asked once a minute then. */
let superagentAbsentAt = 0
async function pollSuperagent(): Promise<void> {
  if (superagentBusy || Date.now() - superagentAbsentAt < 60_000) return
  superagentBusy = true
  // A switch while this read is out: its answer is the old team's, and must not be shown as the new one's.
  const asked = selectedTeam, generation = teamGeneration
  try {
    const [res, list] = await Promise.all([
      controlFetch(`/__dsh_a2a/superagent${asked !== '' ? `?teamId=${encodeURIComponent(asked)}` : ''}`, { cache: 'no-store' }),
      controlFetch('/__dsh_a2a/superagent/teams', { cache: 'no-store' }),
    ])
    if (list.status === 404) superagentAbsentAt = Date.now()
    const { teams = [] } = list.ok ? await list.json() as { teams?: SaState['teams'] } : {}
    if (asked !== selectedTeam || generation !== teamGeneration) return
    // A remembered team that is gone (unbound, another host's list): back to the primary team, not a hidden tab.
    if (asked !== '' && list.ok && !(teams ?? []).some(row => row.id === asked)) { rememberTeam(''); return }
    const own = res.ok ? await res.json() as SaState : null
    // The planning view marks every team's canvas and roles using the lightweight member read endpoint (#1031),
    // instead of downloading full team state for every other team.
    const read = await Promise.all((teams ?? []).filter(row => row.id !== asked && row.canvas !== undefined).map(async (row) => {
      const r = await controlFetch(`/__dsh_a2a/superagent/members?teamId=${encodeURIComponent(row.id)}`, { cache: 'no-store' }).catch(() => undefined)
      return r?.ok === true ? await r.json() as SaMembersView : undefined
    }))
    if (asked !== selectedTeam || generation !== teamGeneration) return
    const others = read.filter((other): other is SaMembersView => other !== undefined)
    const state = own === null ? null : { ...own, teams, selectedTeam: asked }
    bench.updateSuperagent(state)
    teamRoles.update(state === null ? null : [state, ...others])
    if (state !== null && linkedCard !== undefined) { bench.openDecision(linkedCard); linkedCard = undefined }
    // Where it stands depends on whether this host has a 团队 page.
    if ((state !== null || list.status === 404) && linkedPairing !== undefined) { bench.openPairing(linkedPairing.id); linkedPairing = undefined }
  } catch { if (generation === teamGeneration && asked === selectedTeam) { bench.updateSuperagent(null); teamRoles.update(null) } } finally {
    superagentBusy = false
    if (asked !== selectedTeam || generation !== teamGeneration) void pollSuperagent()
  }
}

/** The board's writes that have settled. An answer asked for before the last of them may show a team half made: that write's own poll brings what counts. */
let settledActions = 0
/** Polls under way. The clock starts none beside another: on a slow host they would pile up and take the browser's few connections. */
let polls = 0
/** The polls in the order they were asked in, and the last one shown: what comes later than a newer one is left out, its layout too. */
let turns = 0, shownTurn = 0
/** What a poll reads. It gives up on a host that leaves it without an answer, so that the next one can ask. */
const ask = (path: string): Promise<Response> => controlFetch(path, { cache: 'no-store', signal: AbortSignal.timeout(ANSWER_WITHIN_S * 1000) })
async function poll(): Promise<void> {
  const asked = settledActions, turn = ++turns
  polls++
  try {
    const res = await ask('/__dsh_a2a/state')
    if (!res.ok) throw new Error(`/__dsh_a2a/state ${res.status}`)
    const body = await answerOf<StateBody>(res)
    if (Date.now() - nodePromptCheckedAt >= 15_000) {
      nodePromptCheckedAt = Date.now()
      try {
        const nodes = await ask('/__dsh_a2a/nodes')
        if (!nodes.ok) throw new Error(`nodes ${nodes.status}`)
        const view = await nodes.json() as { bindings?: Array<{ session: string; mounted: unknown; effective: { core: boolean; mutable: boolean } | null }> }
        nodePromptMissing = new Set((view.bindings ?? [])
          .filter(b => b.mounted !== null && b.effective !== null && (b.effective.core === false || b.effective.mutable === false))
          .map(b => b.session))
      } catch { nodePromptMissing.clear() } // unavailable is unknown, not confirmed missing
    }
    const shown = { ...body, sessions: (body.sessions ?? []).map(s => ({ ...s, ...(nodePromptMissing.has(s.id) ? { nodePromptMissing: true } : {}) })) }
    if (turn < shownTurn) return
    shownTurn = turn
    clearFault()
    // canvasFace first: bench.update reads board.available() to pick the
    // mode, so assigning it afterwards held the very first paint in data
    // mode (board display:none, 0px wide) until the next 3s poll — and the
    // board's first reconcile measured a zero-width view.
    canvasFace = body.canvas !== undefined
    bench.update(shown)
    void pollSuperagent()

    // ── The layout answer precedes the first reconcile on purpose ──
    // The board's first build reads `layoutDoc` for saved positions and
    // frame rects; every later pass keeps live geometry ("live rect wins").
    // A layout landing AFTER the build therefore never displaces the ring
    // seats — the refresh-reset-to-middle bug. Until any answer (doc or
    // null) has been seen, a failed GET holds the board one poll rather
    // than building on seats; after that, failures leave the last doc in
    // place and the poll continues.
    if (canvasFace) {
      try {
        const layout = await fetchLayout()
        if (turn < shownTurn) return
        const layoutJson = JSON.stringify(layout ?? null)
        if (layoutJson !== lastLayoutJson) {
          lastLayoutJson = layoutJson
          // Adopt poll-sourced layouts only while nothing is unsaved/in
          // flight — otherwise a slow GET would revert positions the user
          // is still dragging.
          if ((lampState === 'idle' || lampState === 'saved') && !saveLoop.isBusy()) {
            planning.adoptExternalLayout(layout)
          }
        }
        layoutSeen = true
      } catch (err) {
        if (turn < shownTurn) return
        if (!layoutSeen) {
          fault(`canvas layout 获取失败：${String(err)}`)
          return
        }
      }
    } else {
      layoutSeen = true
    }

    // ── Planning board shares this poll: same state payload. ──
    // SessionLite needs `joined: boolean` (workbench rows carry `joined?`):
    // tri-state → boolean without losing the unjoined node-list population.
    const allSessions = (body.sessions ?? []).map(s => ({ ...s, joined: s.joined === true }))
    const teams = [...(body.canvas?.teams ?? [])]
    const peers = (body.peers ?? []).filter(p => p !== null && typeof p === 'object' && typeof (p as { url?: unknown }).url === 'string')
    const inFlight = (body.inFlight ?? []).filter(r => r !== null && typeof r === 'object' && typeof (r as { team?: unknown }).team === 'string' && typeof (r as { peer?: unknown }).peer === 'string' && Number.isFinite((r as { startedAt?: unknown }).startedAt))
    const remoteTeams = (body.remote ?? [])
      .filter(r => r !== null && typeof r === 'object' && typeof (r as { team?: unknown }).team === 'string' && typeof (r as { via?: unknown }).via === 'string')
      .map(r => ({
        team: r.team,
        memberRef:r.memberRef,
        name: r.name,
        via: r.via,
        workspace: r.workspace,
        harness: r.harness,
        ...(r.unreachable === true ? { unreachable: true } : {}),
        ...(typeof r.origin === 'string' && r.origin !== '' ? { origin: r.origin } : {}),
      }))
    // gh#41: the peers' published canvas org rides the board (remote frames).
    const peerOrg = (body.peerOrg as unknown[] ?? [])
      .filter((r): r is { url?: unknown; org?: unknown; unreachable?: unknown } => r !== null && typeof r === 'object')
      .filter(r => typeof r.url === 'string' && Array.isArray(r.org))
      .map(r => ({
        url: r.url as string,
        ...(r.unreachable === true ? { unreachable: true } : {}),
        org: (r.org as unknown[])
          .filter((e): e is { name?: unknown; team?: unknown; members?: unknown; id?: unknown; superagentTeam?: unknown; root?: unknown } => e !== null && typeof e === 'object')
          .filter(e => typeof e.team === 'string' && e.team !== '')
          .map(e => ({ name: typeof e.name === 'string' ? e.name : '', team: e.team as string, members: Array.isArray(e.members) ? e.members.filter((m): m is string => typeof m === 'string') : [],
            // #650: the address add-team takes and the card's markers, for 组成 root 团队.
            ...(typeof e.id === 'string' && e.id !== '' ? { id: e.id } : {}), ...(e.superagentTeam === true ? { superagentTeam: true } : {}), ...(e.root === true ? { root: true } : {}) })),
      }))
    if (asked !== settledActions) return
    planning.reconcile({ sessions: allSessions, teams, peerCount: peers.length, peers, inFlight, remoteTeams, peerOrg })
    mountScopeHints().update(parseScopeHints(body.scopeHints))
  } catch (err) {
    if (turn > shownTurn) fault(`state 轮询失败：${String(err)}`)
  } finally { polls-- }
}

window.addEventListener('beforeunload', () => bench.dispose(), { once: true })
void poll()
window.setInterval(() => {
  if (!document.hidden && polls === 0) void poll()
}, 3000)
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void poll()
})
