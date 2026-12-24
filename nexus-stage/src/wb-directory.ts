/**
 * The 目录 tab (2026-10-23 rewrite): unified search + category chips over
 * its groups — 本机会话 (live first, then asleep, then cold), 命令行客户端, 画布队, 远端节点, 本机日志.
 * Peer hosts moved to the 主机 tab (the directory listed them twice).
 *
 * 本机日志 rows used to read `…arket-review · 48 KB`: the id's last 12
 * characters and a size. They now group by day (今天 / 昨天 / 更早), carry a
 * relative time, and show a learned title — the first user line of the
 * transcript, captured when the log is opened in the chat drawer (the list
 * face itself returns only id / mtime / size). When the host caps the list,
 * the group says how many it is showing out of how many.
 * Rows are attacker-shaped data: textContent only.
 * @module nexus-stage/wb-directory
 */
import type { CanvasTeamRow, StateBody } from './workbench'
import type { ChatTarget } from './wb-chat'
import { displayName } from './stage-name'
import { makeSessionDraggable } from './session-drag'
import { asleep, sleepLine, sleepNote } from './sleep'
import { remoteSourceKey } from './remote-source'
import { harnessName } from './harness-names'

export type DirFilter = 'all' | 'local' | 'canvas' | 'remote' | 'logs'

export const DIRECTORY_FILTERS: ReadonlyArray<{ key: DirFilter; label: string; hint: string }> = [
  { key: 'all', label: '全部', hint: '不过滤：目录全部条目' },
  { key: 'local', label: '本机', hint: '本机会话节点，睡着的和冷的也在；还有落户在本机的命令行客户端' },
  { key: 'canvas', label: '队', hint: '画布队（人类手工分配的组队）' },
  { key: 'remote', label: '远端', hint: '远端会话队（来自对端卡片）' },
  { key: 'logs', label: '日志', hint: '本机日志：不在网络目录里的会话档案' },
]

export interface LogRow { readonly id: string; readonly mtimeMs: number; readonly sizeBytes: number }

export interface DirectoryContext {
  readonly state: StateBody
  readonly logs: ReadonlyArray<LogRow>
  /** How many logs the host holds (the list face is capped); undefined when unknown. */
  readonly logTotal?: number
  /** Learned log titles by session id. */
  readonly titles: ReadonlyMap<string, string>
  /** Lowercased search text ('' = none). */
  readonly search: string
  readonly filter: DirFilter
  readonly now: number
  openChat(target: ChatTarget): void
  selectCanvas(row: CanvasTeamRow): void
  /** Shows everything again: no search text, no filter. */
  resetFilter(): void
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className !== undefined) node.className = className
  return node
}

/** Lowercased haystack for the unified search. */
function haystack(...parts: ReadonlyArray<string | readonly string[] | undefined>): string {
  const flat: string[] = []
  for (const p of parts) {
    if (p === undefined) continue
    if (typeof p === 'string') flat.push(p)
    else flat.push(...p)
  }
  return flat.join(' ').toLowerCase()
}

function ago(ms: number, now: number): string {
  const s = Math.max(0, Math.round((now - ms) / 1000))
  if (s < 60) return '刚刚'
  const m = Math.round(s / 60)
  if (m < 60) return `${m} 分钟前`
  const h = Math.round(m / 60)
  if (h < 48) return `${h} 小时前`
  return `${Math.round(h / 24)} 天前`
}

function fmtSize(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)} MB` : n >= 1_000 ? `${Math.round(n / 1_000)} KB` : `${n} B`
}

/** Local-calendar day bucket relative to `now`. */
function dayBucket(ms: number, now: number): '今天' | '昨天' | '更早' {
  const startOfToday = new Date(now)
  startOfToday.setHours(0, 0, 0, 0)
  const t0 = startOfToday.getTime()
  if (ms >= t0) return '今天'
  if (ms >= t0 - 86_400_000) return '昨天'
  return '更早'
}

/** Render the directory into `box`; returns the tab badge text. */
export function renderDirectory(box: HTMLElement, ctx: DirectoryContext): string {
  // Reuse keyed groups/rows: a poll must not detach a button under a pointer or native drag.
  const oldGroups = new Map(Array.from(box.querySelectorAll<HTMLElement>(':scope > .wb-dir-group')).map(g => [g.dataset.directoryGroup, g]))
  const oldRows = new Map(Array.from(box.querySelectorAll<HTMLButtonElement>('.wb-item[data-directory-key]')).map(row => [row.dataset.directoryKey, row]))
  const wanted = new Map<HTMLElement, Set<Node>>([[box, new Set<Node>()]])
  const offsets = new Map<HTMLElement, number>()
  const place = (parent: HTMLElement, node: HTMLElement): void => {
    const keep = wanted.get(parent) ?? new Set<Node>(); keep.add(node); wanted.set(parent, keep)
    const offset = offsets.get(parent) ?? 0
    if (parent.children[offset] !== node) parent.insertBefore(node, parent.children[offset] ?? null)
    offsets.set(parent, offset + 1)
  }
  const text = (node: HTMLElement, value: string): void => { if (node.textContent !== value) node.textContent = value }
  const { state, search, filter } = ctx
  const filtering = search !== '' || filter !== 'all'
  const admit = (cat: DirFilter, hay: string): boolean => (filter === 'all' || filter === cat) && (search === '' || hay.includes(search))

  const group = (label: string, count: number, extra?: string): HTMLElement => {
    const g = oldGroups.get(label) ?? el('div', 'wb-dir-group')
    g.dataset.directoryGroup = label
    let head = g.querySelector<HTMLElement>(':scope > .wb-dir-head')
    if (!head) { head = el('div', 'wb-dir-head'); head.appendChild(el('span', 'wb-dir-head-label')) }
    text(head.querySelector<HTMLElement>('.wb-dir-head-label')!, `${label} · ${count}`)
    let note = head.querySelector<HTMLElement>('.wb-dir-head-note')
    if (extra === undefined) note?.remove()
    else { if (!note) { note = el('span', 'wb-dir-head-note'); head.appendChild(note) }; text(note, extra) }
    place(g, head); place(box, g)
    return g
  }
  const row = (parent: HTMLElement, key: string, dotClass: string, glyph: string, label: string, sub: string, onClick: () => void, tip?: string): HTMLButtonElement => {
    const item = oldRows.get(key) ?? el('button', 'wb-item')
    item.dataset.directoryKey = key; item.type = 'button'
    if (!item.firstElementChild) {
      item.appendChild(el('span', 'wb-dot'))
      const copy = el('span', 'wb-item-text'); copy.appendChild(el('span', 'wb-item-label')); item.appendChild(copy)
    }
    const dot = item.querySelector<HTMLElement>('.wb-dot')!
    dot.className = `wb-dot ${dotClass}`; text(dot, glyph)
    const copy = item.querySelector<HTMLElement>('.wb-item-text')!
    text(copy.querySelector<HTMLElement>('.wb-item-label')!, label)
    let detail = copy.querySelector<HTMLElement>('.wb-item-sub')
    if (!sub) detail?.remove()
    else { if (!detail) { detail = el('span', 'wb-item-sub'); copy.appendChild(detail) }; text(detail, sub) }
    // Remove obsolete decorations before the current facts below add their own.
    item.querySelectorAll('.wb-item-badge,.wb-node-warning,.wb-unreachable-note').forEach(n => n.remove())
    item.classList.remove('is-node-prompt-missing', 'is-unreachable', 'is-untitled')
    item.title = tip ?? ''; item.onclick = onClick
    place(parent, item)
    return item
  }
  const badges = (item: HTMLElement, teams: readonly string[] | undefined): void => {
    if (teams === undefined || teams.length === 0) return
    const chip = el('span', 'wb-item-badge')
    const names = teams.map(t => t.slice(t.lastIndexOf('/') + 1))
    chip.textContent = `▤ ${names.slice(0, 2).join(' ')}${names.length > 2 ? ` +${names.length - 2}` : ''}`
    chip.title = `画布队：${teams.join(' · ')}`
    item.appendChild(chip)
  }

  // ── 本机会话: live first, then asleep, then cold ──
  const sessions = (state.sessions ?? []).filter(s => admit('local', haystack(displayName(s), s.team, s.label, s.id, s.canvasTeams)))
  const live = sessions.filter(s => s.live === true)
  const sleeping = sessions.filter(asleep)
  const cold = sessions.filter(s => s.live !== true && !asleep(s))
  if (sessions.length > 0) {
    const counts = [`${live.length} 在线`, ...(sleeping.length > 0 ? [`${sleeping.length} 睡着`] : []), ...(cold.length > 0 ? [`${cold.length} 冷`] : [])]
    const g = group('本机会话', sessions.length, counts.length > 1 ? counts.join(' · ') : undefined)
    for (const s of [...live, ...sleeping, ...cold]) {
      const isLive = s.live === true
      const missing = s.nodePromptMissing === true
      const note = sleepNote(s) || (isLive ? '' : '冷')
      const item = row(g, 'session:' + s.id, isLive ? 'wb-dot-live' : 'wb-dot-cold', isLive ? '●' : '○', displayName(s), note === '' ? s.team : `${note} · ${s.team}`,
        () => ctx.openChat({ kind: 'session', id: s.id, title: displayName(s), sub: s.team, team: s.team, live: s.live }), [s.id, sleepLine(s)].filter(Boolean).join('\n'))
      if (missing) {
        item.classList.add('is-node-prompt-missing')
        const note = el('span', 'wb-node-warning')
        note.textContent = '本会话的组装不含节点段'
        item.querySelector('.wb-item-text')?.appendChild(note)
      }
      badges(item, s.canvasTeams)
      makeSessionDraggable(item, s.id)
    }
  }

  // ── 命令行客户端: the identities of other harnesses that have their home on this host ──
  const clients = (state.clients ?? []).filter(c => admit('local', haystack(c.name, c.team, c.harness, harnessName(c))))
  if (clients.length > 0) {
    const g = group('命令行客户端', clients.length)
    for (const c of clients) {
      const away = c.offline === true
      row(g, 'client:' + c.team, away ? 'wb-dot-cold' : 'wb-dot-live', away ? '○' : '●', c.name, `${harnessName(c)}${away ? ' · 离线' : ''}`,
        () => ctx.openChat({ kind: 'remote', team: c.team, title: c.name, sub: c.team }), c.team)
    }
  }

  // ── 画布队 ──
  const canvases = (state.canvas?.teams ?? []).filter(t => admit('canvas', haystack(t.name, t.team, t.members.map(m => m.team ?? m.id))))
  if (canvases.length > 0) {
    const g = group('画布队', canvases.length)
    for (const t of canvases) {
      const remote = t.members.filter(m => m.remote === true).length
      row(g, 'canvas:' + t.team, 'wb-dot-canvas', '▤', t.name, `${t.members.length} 成员${remote > 0 ? ` · ${remote} 远端` : ''}`, () => ctx.selectCanvas(t), t.team)
    }
  }

  // ── 远端节点 ──
  const remote = (state.remote ?? []).filter(r => admit('remote', haystack(displayName(r), r.team, r.origin, r.workspace, r.harness, harnessName(r), r.canvasTeams)))
  if (remote.length > 0) {
    const g = group('远端节点', remote.length)
    const counts = new Map<string, number>()
    for (const r of remote) { const key = remoteSourceKey(r); counts.set(key, (counts.get(key) ?? 0) + 1) }
    const occurrence = new Map<string, number>()
    for (const r of remote) {
      const key = remoteSourceKey(r), index = occurrence.get(key) ?? 0
      occurrence.set(key, index + 1)
      const item = row(g, 'remote:' + JSON.stringify([key, index]), 'wb-dot-remote', '◇', displayName(r), [harnessName(r), r.origin !== undefined && r.origin !== '' ? r.origin : r.team].filter(Boolean).join(' · '),
        () => ctx.openChat({ kind: 'remote', team: r.team, title: displayName(r), sub: r.team, row: r }), r.team)
      if (r.unreachable === true) {
        item.classList.add('is-unreachable')
        const note = el('span', 'wb-unreachable-note')
        note.textContent = '对端未应答（显示的是最后已知状态）'
        item.querySelector('.wb-item-text')?.appendChild(note)
      }
      if ((counts.get(key) ?? 0) > 1) {
        item.classList.add('is-node-prompt-missing')
        const note = el('span', 'wb-node-warning')
        note.textContent = '目录身份重复，来源待核实（保留各条记录）'
        item.querySelector('.wb-item-text')?.appendChild(note)
      }
      badges(item, r.canvasTeams)
    }
  }

  // ── 本机日志: every local log artifact not already shown as a network row ──
  // (0.6.12 reachability: reading is host-scoped, the network directory is
  // not the reading gate), newest first, grouped by day.
  const networkIds = new Set((state.sessions ?? []).map(s => s.id))
  const logs = ctx.logs.filter(l => !networkIds.has(l.id) && admit('logs', haystack(l.id, ctx.titles.get(l.id))))
  if (logs.length > 0) {
    const capped = ctx.logTotal !== undefined && ctx.logTotal > ctx.logs.length
    const g = group('本机日志', logs.length, capped ? `显示 ${ctx.logs.length} / 共 ${ctx.logTotal}` : undefined)
    let bucket = ''
    for (const l of [...logs].sort((a, b) => b.mtimeMs - a.mtimeMs)) {
      const b = dayBucket(l.mtimeMs, ctx.now)
      if (b !== bucket) {
        bucket = b
        const day = el('div', 'wb-dir-day'); day.textContent = b; place(g, day)
      }
      const title = ctx.titles.get(l.id)
      const item = row(g, 'log:' + l.id, 'wb-dot-log', '❐', title ?? `会话 …${l.id.slice(-12)}`, `${ago(l.mtimeMs, ctx.now)} · ${fmtSize(l.sizeBytes)}`,
        () => ctx.openChat({ kind: 'log', id: l.id, title: title ?? `…${l.id.slice(-12)}`, sub: '本机日志' }),
        `${l.id}\n${new Date(l.mtimeMs).toLocaleString()} · ${fmtSize(l.sizeBytes)}`)
      if (title === undefined) item.classList.add('is-untitled')
    }
  }

  if (sessions.length + clients.length + canvases.length + remote.length + logs.length === 0) {
    let empty = box.querySelector<HTMLElement>(':scope > .wb-dir-empty')
    if (empty === null) {
      empty = el('div', 'wb-dir-empty')
      const reset = el('button', 'wb-btn wb-dir-reset')
      reset.type = 'button'
      reset.textContent = '清空筛选'
      reset.addEventListener('click', () => ctx.resetFilter())
      empty.append(el('span'), reset)
    }
    text(empty.querySelector('span')!, filtering ? '无匹配条目' : '目录为空')
    empty.querySelector('button')!.hidden = !filtering
    place(box, empty)
  }
  for (const [parent, keep] of wanted) for (const node of Array.from(parent.childNodes)) if (!keep.has(node)) node.remove()
  const allSessions = state.sessions ?? []
  const liveAll = allSessions.filter(s => s.live === true).length
  return `${liveAll}/${allSessions.length}`
}

// ── learned log titles (per-viewer convenience, browser-local) ──
const TITLE_KEY = 'dsh-a2a.logtitles'
const TITLE_CAP = 300
const TITLE_MAX = 60

/** Load the learned titles; storage can be absent or throw — an empty map then. */
export function loadLogTitles(): Map<string, string> {
  try {
    const raw = window.localStorage.getItem(TITLE_KEY)
    const parsed = raw === null ? null : JSON.parse(raw) as unknown
    if (parsed !== null && typeof parsed === 'object') {
      return new Map(Object.entries(parsed as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'))
    }
  } catch { /* fall through */ }
  return new Map()
}

/** Learn a title from a transcript (first user line, else first line); true when it changed. */
export function learnLogTitle(titles: Map<string, string>, id: string, messages: ReadonlyArray<{ role: string; text: string }>): boolean {
  const source = messages.find(m => m.role === 'user' && m.text.trim() !== '') ?? messages.find(m => m.text.trim() !== '')
  if (source === undefined) return false
  const line = source.text.trim().split('\n')[0]!.trim()
  const title = line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}…` : line
  if (titles.get(id) === title) return false
  titles.delete(id)
  titles.set(id, title)
  while (titles.size > TITLE_CAP) titles.delete(titles.keys().next().value as string)
  try {
    window.localStorage.setItem(TITLE_KEY, JSON.stringify(Object.fromEntries(titles)))
  } catch { /* per-viewer convenience only */ }
  return true
}
