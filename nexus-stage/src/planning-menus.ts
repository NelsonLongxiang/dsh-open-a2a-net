/**
 * The planning board's popovers: the 建队 dialog (focus-trapped modal: a name and the sessions to tick),
 * the node / frame-head context menu (single-level drill-down, full
 * keyboard parity) and the 未入网 dropdown on the toolbar. Split out of
 * planning-view (which keeps gestures, rendering and reconcile); the view
 * hands in the model, its element anchors and the write channel, and asks
 * back only through the returned surface.
 * @module nexus-stage/planning-menus
 */
import { reorderOps, type CanvasAction } from './canvas-ops'
import type { PlanningSession, PlanningTeam, UnloadedSession } from './planning-types'
import type { WorldModel } from './world'

export type MenuTarget = { kind: 'node'; id: string } | { kind: 'frame'; name: string }
export type MenuLevel = 'root' | 'join' | 'leave' | 'promote'

export interface MenusDeps {
  readonly root: HTMLElement
  /** The toolbar's 未入网 chip: the dropdown anchors to it and it shows the count. */
  readonly netBtn: HTMLButtonElement
  readonly signal: AddEventListenerOptions
  readonly model: WorldModel
  /** Canvas teams from the latest poll. */
  teams(): ReadonlyArray<PlanningTeam>
  /** This host's sessions from the latest poll, those not in the network included. */
  sessions(): ReadonlyArray<PlanningSession>
  /** This host's sessions that are not loaded. */
  unloaded(): Promise<ReadonlyArray<UnloadedSession>>
  /** Let a session into the network, loaded or not; whether the host did. */
  join(session: UnloadedSession): Promise<boolean>
  /** Whether the frame of that name is a team of another host. */
  isMirror(frame: string): boolean
  /** superagent-root-team S3: whether the frame's team is marked a root (for 设为/取消 root). */
  isRoot(frame: string): boolean
  /** The card or frame-head element a menu re-focuses on close. */
  anchorFor(target: MenuTarget): HTMLElement | null
  emit(a: CanvasAction): void
  notice(kind: 'error' | 'info', text: string): void
  /** #650: extra frame-menu items (「加入 root「R」」, the keyboard twin of dropping a frame on a root). */
  frameItems?(frame: string): HTMLButtonElement[]
}

export interface PlanningMenus {
  menuItem(label: string, enabled: boolean, onPick: () => void): HTMLButtonElement
  isMenuOpen(): boolean
  isDialogOpen(): boolean
  closeMenu(): void
  openMenu(x: number, y: number, target: MenuTarget, level?: MenuLevel, anchor?: HTMLElement): void
  /** Context menu from a real contextmenu event or the keyboard equivalent. */
  contextMenuAt(x: number, y: number, target: Element | null): void
  openNameDialog(ids: readonly string[]): void
  startCreateFromSelection(): void
  toggleNetMenu(): void
  /** Latest unjoined sessions: refreshes the chip's count and closes an emptied dropdown. */
  setUnjoined(sessions: ReadonlyArray<PlanningSession>): void
}

/** Puts a popover that is in the page at that place, moved as far as it takes to keep it inside the window. */
export function place(el: HTMLElement, left: number, top: number): void {
  el.style.left = `${String(Math.max(8, Math.min(left, window.innerWidth - el.offsetWidth - 8)))}px`
  el.style.top = `${String(Math.max(8, Math.min(top, window.innerHeight - el.offsetHeight - 8)))}px`
}

/** Puts one under its button. What does not fit the window scrolls (`--room` in the style sheet): it must not cover the button that closes it. */
export function placeUnder(el: HTMLElement, button: HTMLElement): void {
  const { left, bottom } = button.getBoundingClientRect()
  el.style.setProperty('--room', `${String(Math.max(120, window.innerHeight - bottom - 14))}px`)
  place(el, left, bottom + 6)
}

/** Shuts what lies open on the board, the last one opened, in the way it does so itself: Escape is its key wherever the
 *  focus is, for a press on its words puts the focus on the board. Says whether something was open. */
export function shutTop(board: HTMLElement): boolean {
  const top = Array.from(board.querySelectorAll(':scope > .p-menu, :scope > .p-dialog')).at(-1)
  top?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))
  return top !== undefined
}

export function createPlanningMenus(d: MenusDeps): PlanningMenus {
  const { root, netBtn, signal, model } = d

  // ── 建队：what is selected, ticked in a dialog with this host's other sessions → create-team ──
  function selectedByY(): string[] {
    return model
      .selectedIds()
      .map(id => ({ id, y: model.getNode(id)?.y ?? 0 }))
      .sort((a, b) => a.y - b.y)
      .map(r => r.id)
  }

  function startCreateFromSelection(): void {
    if (dialog !== null) return
    // gh#20 W-B: a mixed local+remote selection composes a cross-host team —
    // peers ride their zone/id8 handle at the server boundary. A peer
    // without a handle yet (no remote team rows) cannot join: it is left out.
    openNameDialog(selectedByY().filter(id => {
      const node = model.getNode(id)
      return node !== undefined && (node.remote !== true || (node.remoteHandle !== undefined && node.remoteHandle !== ''))
    }))
  }

  let dialog: {
    wrap: HTMLDivElement
    restoreFocus: HTMLElement | null
  } | null = null

  function openNameDialog(ids: readonly string[]): void {
    const wrap = document.createElement('div')
    wrap.className = 'p-dialog'
    const panel = document.createElement('div')
    panel.className = 'p-dialog-panel'
    panel.setAttribute('role', 'dialog')
    panel.setAttribute('aria-modal', 'true')
    panel.setAttribute('aria-labelledby', 'p-dialog-title')
    const title = document.createElement('div')
    title.id = 'p-dialog-title'
    title.className = 'p-dialog-title'
    const input = document.createElement('input')
    input.className = 'p-dialog-input'
    input.maxLength = 40
    input.setAttribute('aria-label', '团队名')
    input.placeholder = '团队名'
    const hint = document.createElement('div')
    hint.className = 'p-dialog-hint'
    hint.textContent = '勾上要进队的会话。活先给本机排在上面的，别的主机的在最后；还没入网的会一起入网。'
    const find = document.createElement('input')
    find.type = 'search'
    find.className = 'p-dialog-input'
    find.setAttribute('aria-label', '找会话')
    find.placeholder = '按名字或目录找会话'
    const list = document.createElement('div')
    list.className = 'p-dialog-list'
    list.setAttribute('role', 'group')
    list.setAttribute('aria-label', '进队的会话')
    // First what was picked on the board or in the node list, then this host's other sessions: free ones, those outside the network, those with a team.
    const teamsOf = (id: string): number => model.getNode(id)?.memberships.length ?? 0
    const rank = (s: PlanningSession): number => (s.joined !== true ? 1 : teamsOf(s.id) === 0 ? 0 : 2)
    const here = d.sessions()
    const rowOf = (id: string, session: Partial<PlanningSession> | undefined) => {
      const node = model.getNode(id)
      const local = node?.remote !== true, joined = !local || session?.joined === true
      const text = [session?.name, session?.label, node?.name, node?.label, id].find(t => t !== undefined && t !== '')!
      const row = document.createElement('label')
      row.className = 'p-noderow'
      const box = document.createElement('input')
      box.type = 'checkbox'
      box.checked = ids.includes(id)
      const name = document.createElement('span')
      name.className = 'p-nodename'
      name.textContent = text
      name.title = [session?.team ?? id, session?.workspace].filter(Boolean).join(' · ')
      row.append(box, name)
      const note = !joined ? '未入网' : teamsOf(id) > 0 ? `队×${String(teamsOf(id))}` : ''
      const tag = document.createElement('span')
      tag.className = 'p-teamcount'
      tag.textContent = note
      if (note !== '') row.appendChild(tag)
      const r = {
        id, text, joined, box, row, tag, session: { label: text, ...session, id }, words: `${text} ${session?.workspace ?? ''}`.toLowerCase(),
        // One that was in the network, or was let in from here, and is not any more. Of the others the host says so when they are to join.
        gone: (): boolean => (local ? r.joined && !d.sessions().some(s => s.id === id && s.joined === true) : (model.getNode(id)?.remoteHandle ?? '') === ''),
      }
      return r
    }
    const rows = [...ids, ...here.filter(s => !ids.includes(s.id)).sort((a, b) => rank(a) - rank(b)).map(s => s.id)].map(id => rowOf(id, here.find(s => s.id === id)))
    // What is ticked stays in sight, whatever is looked for.
    const show = (): void => {
      const at = document.activeElement as HTMLElement | null
      find.hidden = rows.length <= 8
      list.replaceChildren(...rows.filter(r => r.box.checked || r.words.includes(find.value.trim().toLowerCase())).map(r => r.row))
      if (list.contains(at)) at?.focus({ preventScroll: true }) // a row that is put back has lost it, and Esc with it
    }
    find.addEventListener('input', show)
    show()
    // The host loads a session only when something comes for it, so most of them are not in the poll. They join as they are.
    d.unloaded().then(found => {
      rows.push(...found.filter(s => !rows.some(r => r.id === s.id)).map(s => rowOf(s.id, s))); show()
    }, () => { hint.textContent += '没载入的会话没读出来：先在 DSH 里打开它，再来建队。' })
    const err = document.createElement('div')
    err.className = 'p-dialog-err'
    err.setAttribute('aria-live', 'polite')
    const row = document.createElement('div')
    row.className = 'p-dialog-row'
    const okBtn = document.createElement('button')
    okBtn.type = 'button'
    okBtn.textContent = '组建'
    const cancelBtn = document.createElement('button')
    cancelBtn.type = 'button'
    cancelBtn.textContent = '取消'
    row.append(okBtn, cancelBtn)
    panel.append(title, input, hint, find, list, err, row)
    wrap.appendChild(panel)
    root.appendChild(wrap)

    const restoreFocus = document.activeElement as HTMLElement | null
    const close = (): void => {
      wrap.remove()
      dialog = null
      restoreFocus?.focus()
    }
    const picked = (): typeof rows => rows.filter(r => r.box.checked)
    /** How many are ticked, most of them out of sight in a long list; what was wrong goes with the next change. */
    const changed = (): void => {
      const n = picked().length
      title.textContent = n > 0 ? `组建团队（已选 ${String(n)} 个会话）` : '组建团队'; err.textContent = ''
    }
    changed()
    for (const [part, type] of [[list, 'change'], [input, 'input']] as const) part.addEventListener(type, changed)
    const problem = (): string | undefined => {
      const name = input.value.trim(), gone = picked().find(r => r.gone())
      if (name === '' || name.length > 40 || name.includes('/') || name.startsWith('roster:') || /^\d+$/.test(name)) return '队名需 1..40 字，不含“/”、通配符或保留前缀，不为纯数字'
      if (d.isMirror(name)) return '别的主机有同名的队，请换一个名字'
      if (picked().length === 0) return '先勾上要进队的会话'
      return gone !== undefined ? `「${gone.text}」现在不在网络里，请重新选择` : undefined
    }
    const confirm = async (): Promise<void> => {
      if (okBtn.disabled) return
      let wrong = problem()
      okBtn.disabled = true; err.textContent = ''
      // One after the other. What was changed meanwhile counts: the name and the ticks are read again after each.
      for (let r; wrong === undefined && (r = picked().find(r => !r.joined)) !== undefined; wrong ??= problem()) {
        okBtn.textContent = '正在入网…'; input.focus() // a disabled button loses the focus, and Esc with it
        r.joined = await d.join(r.session)
        if (!wrap.isConnected) return // cancelled
        if (r.joined) r.tag.remove(); else wrong = `「${r.text}」没能入网，团队没有建`
      }
      okBtn.disabled = false; okBtn.textContent = '组建'
      if (wrong !== undefined) { err.textContent = wrong; input.focus(); return }
      const name = input.value.trim(), members = picked()
      close()
      if (model.getFrame(name) !== undefined) {
        // Duplicate name: host create is idempotent-ok, but the optimistic
        // create-team would WIPE the existing members and overwrite its saved
        // frame rect. Join instead — same wire result, nothing destroyed.
        d.notice('info', `已加入现有团队「${name}」`)
        d.emit({ type: 'add-member', team: name, ids: members.map(r => r.id) })
        return
      }
      d.emit({ type: 'create-team', name, ids: members.map(r => r.id), created: true })
    }
    okBtn.addEventListener('click', () => void confirm())
    cancelBtn.addEventListener('click', close)
    input.addEventListener('keydown', (ev) => {
      const e = ev as KeyboardEvent
      if (e.key === 'Enter') { e.preventDefault(); if (!e.repeat) void confirm() }
      if (e.key === 'Escape') { e.preventDefault(); close() }
    })
    // The board's own presses and wheel never see what happens in here: a press focuses a field, the wheel scrolls the list.
    for (const type of ['pointerdown', 'contextmenu', 'wheel'] as const) wrap.addEventListener(type, ev => ev.stopPropagation(), signal)
    // Focus trap (aria-modal must not be a false promise): Tab cycles what
    // can be focused; Esc anywhere in the panel cancels.
    wrap.addEventListener('keydown', (ev) => {
      const e = ev as KeyboardEvent
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return }
      if (e.key !== 'Tab') return
      e.preventDefault()
      const focusables = Array.from(panel.querySelectorAll<HTMLElement>('input:not([hidden]), button:enabled'))
      const idx = focusables.indexOf(document.activeElement as HTMLElement)
      const next = e.shiftKey
        ? focusables[(idx - 1 + focusables.length) % focusables.length]
        : focusables[(idx + 1) % focusables.length]
      next?.focus()
    }, signal)
    dialog = { wrap, restoreFocus }
    input.focus()
  }

  // ── context menu（节点/框头；下钻单层；键盘全等）──
  let menu: HTMLDivElement | null = null
  let menuTarget: MenuTarget | undefined
  let menuLevel: MenuLevel = 'root'
  let menuAnchor: HTMLElement | null = null

  // ── 未入网会话 dropdown（面板瘦身后迁入的入网面）──
  let netMenu: HTMLDivElement | null = null
  let lastUnjoined: ReadonlyArray<PlanningSession> = []
  function closeNetMenu(): void {
    netMenu?.remove()
    netMenu = null
  }
  // Outside-click dismissal: the dropdown lives at root level, so canvas presses never reach a menu-local handler, and
  // focus leaves with the first outside click, killing the Escape path too (the stuck-dropdown defect the owner hit). The
  // trigger button stays exempt so its click still toggles. One listener for all openings.
  document.addEventListener('pointerdown', (ev) => {
    if (netMenu === null) return
    const t = ev.target as Element | null
    if (t !== null && (t.closest('.p-netmenu') !== null || t === netBtn || netBtn.contains(t))) return
    closeNetMenu()
  }, signal)
  function toggleNetMenu(): void {
    if (netMenu !== null) { closeNetMenu(); return }
    if (lastUnjoined.length === 0) return
    const el = document.createElement('div')
    el.className = 'p-menu p-netmenu'
    el.setAttribute('role', 'menu')
    el.setAttribute('aria-label', '未入网会话')
    for (const s of lastUnjoined) {
      el.appendChild(menuItem(`${s.name !== undefined && s.name !== '' ? s.name : s.label} — 入网`, true, () => {
        closeNetMenu()
        d.emit({ type: 'join-network', id: s.id })
      }))
    }
    netMenu = el
    // Menus append to root (not document.body): the .p-menu styles are
    // #dsh-plan-scoped, and root has no transformed ancestor, so fixed
    // positioning stays viewport-relative.
    root.appendChild(el)
    placeUnder(el, netBtn)
    el.addEventListener('keydown', (ev) => {
      if ((ev as KeyboardEvent).key === 'Escape') {
        ev.stopPropagation()
        closeNetMenu()
        netBtn.focus()
      }
    })
    el.querySelector('button')?.focus()
  }

  function closeMenu(): void {
    menu?.remove()
    menu = null
    menuTarget = undefined
    menuLevel = 'root'
    // The anchor may have been detached by a poll while the menu was open —
    // focus() on a detached node drops focus to body and the canvas goes deaf.
    if (menuAnchor !== null && menuAnchor.isConnected) menuAnchor.focus()
    else root.focus()
    menuAnchor = null
  }

  function menuItem(label: string, enabled: boolean, onPick: () => void): HTMLButtonElement {
    const b = document.createElement('button')
    b.type = 'button'
    b.setAttribute('role', 'menuitem')
    b.textContent = label
    if (!enabled) { b.disabled = true; b.setAttribute('aria-disabled', 'true') }
    else b.addEventListener('click', () => { closeMenu(); onPick() })
    return b
  }

  function openMenu(x: number, y: number, target: MenuTarget, level: MenuLevel = 'root', anchor?: HTMLElement): void {
    // Re-seed the anchor after a drill-down: closeMenu focuses whatever this
    // menu was anchored to, or keyboard focus falls to body and the canvas
    // goes deaf.
    if (anchor !== undefined) menuAnchor = anchor
    if (menuAnchor === null) menuAnchor = d.anchorFor(target)
    menu?.remove()
    menuTarget = target
    menuLevel = level
    const el = document.createElement('div')
    el.className = 'p-menu'
    el.setAttribute('role', 'menu')
    el.setAttribute('aria-label', '团队操作')
    let items: HTMLButtonElement[] = []
    if (target.kind === 'frame') {
      items = [menuItem(`解散团队「${target.name}」`, true, () => d.emit({ type: 'remove-team', name: target.name }))]
      // superagent-root-team S3: the owner marks a team as a root (or unmarks it) right where the team lives.
      const root = d.isRoot(target.name)
      items.push(menuItem(root ? `取消根团队「${target.name}」` : `设为根团队「${target.name}」`, true, () => d.emit({ type: 'set-root', name: target.name, root: !root })))
      items.push(...d.frameItems?.(target.name) ?? [])
    } else {
      const id = target.id
      if (level === 'root') {
        items.push(menuItem('组成团队…', true, startCreateFromSelection))
        const teamsOf = model.getNode(id)?.memberships.map(m => m.team) ?? []
        if (d.teams().length > 0) {
          items.push(menuItem('加入团队 ▸', true, () => openMenu(x, y, target, 'join')))
          if (teamsOf.length > 0) items.push(menuItem('置顶路由 ▸', true, () => openMenu(x, y, target, 'promote')))
        }
        // A card that is only in mirror frames (a peer's team) still has a team to leave.
        if (teamsOf.length > 0) items.push(menuItem('离队 ▸', true, () => openMenu(x, y, target, 'leave')))
        // Network-level leave (distinct from canvas-team membership): the
        // panel-slim migration moved the join/leave toggle here. Remote
        // nodes are read-only entries — never a leave target.
        if (model.getNode(id)?.remote !== true) {
          items.push(menuItem('退网', true, () => d.emit({ type: 'leave-network', id })))
        }
      } else {
        items.push(menuItem('‹ 返回', true, () => openMenu(x, y, target, 'root')))
        for (const t of d.teams()) {
          if (level === 'join') {
            const already = (model.getNode(id)?.memberships.some(m => m.team === t.name)) ?? true
            items.push(menuItem(already ? `${t.name}（已加入）` : t.name, !already, () => d.emit({ type: 'add-member', team: t.name, ids: [id] })))
          } else if (level === 'leave') {
            const member = (model.getNode(id)?.memberships.some(m => m.team === t.name)) ?? false
            items.push(menuItem(t.name, member, () => d.emit({ type: 'remove-member', team: t.name, ids: [id] })))
          } else {
            const member = (model.getNode(id)?.memberships.some(m => m.team === t.name)) ?? false
            items.push(menuItem(t.name, member, () => {
              const current = model.teamMemberIds(t.name)
              const desired = [id, ...current.filter(x => x !== id)]
              d.emit({ type: 'reorder', team: t.name, ops: reorderOps(current, desired) })
            }))
          }
        }
        // d.teams() is this host's own teams; a mirror frame's membership leaves through
        // the owner's relay (the view adds fleetPeer), so list those memberships too.
        if (level === 'leave') {
          const local = new Set(d.teams().map(t => t.name))
          for (const m of model.getNode(id)?.memberships ?? []) {
            if (!local.has(m.team)) items.push(menuItem(m.team, true, () => d.emit({ type: 'remove-member', team: m.team, ids: [id] })))
          }
        }
      }
    }
    el.append(...items)
    el.style.left = `${Math.min(x, window.innerWidth - 200)}px`
    const menuH = items.length * 30 + 8
    el.style.top = `${Math.max(8, Math.min(y, window.innerHeight - menuH - 8))}px`
    el.addEventListener('keydown', (ev) => {
      const e = ev as KeyboardEvent
      const buttons = Array.from(el.querySelectorAll<HTMLButtonElement>('[role=menuitem]'))
      const idx = buttons.indexOf(document.activeElement as HTMLButtonElement)
      if (e.key === 'ArrowDown') { e.preventDefault(); buttons[(idx + 1 + buttons.length) % buttons.length]?.focus() }
      else if (e.key === 'ArrowUp') { e.preventDefault(); buttons[(idx - 1 + buttons.length) % buttons.length]?.focus() }
      else if (e.key === 'Home') { e.preventDefault(); buttons[0]?.focus() }
      else if (e.key === 'End') { e.preventDefault(); buttons[buttons.length - 1]?.focus() }
      else if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation() // drill-back is menu-internal; root must not double-close
        if (menuLevel !== 'root') openMenu(x, y, target, 'root')
        else closeMenu()
      }
    })
    root.appendChild(el)
    menu = el
    items[0]?.focus()
  }

  /** Context menu from a real contextmenu event or the keyboard equivalent. */
  function contextMenuAt(x: number, y: number, target: Element | null): void {
    if (dialog !== null) return
    // gh#20 W-B: a peer WITH a remote handle gets the roster menu (加入团队
    // composes a cross-host team through the handle boundary); a peer
    // WITHOUT one stays a read-only entry (nothing the server would accept).
    const probeNode = target?.closest<HTMLElement>('.p-node') ?? null
    if (probeNode !== null) {
      const probe = model.getNode(probeNode.dataset.id ?? '')
      if (probe?.remote === true && (probe.remoteHandle === undefined || probe.remoteHandle === '')) return
    }
    const nodeEl = probeNode
    const headEl = target?.closest<HTMLElement>('.p-frame-head') ?? null
    if (nodeEl !== null) {
      const id = nodeEl.dataset.id ?? ''
      if (!model.isSelected(id)) model.setSelection([id])
      menuAnchor = nodeEl
      openMenu(x, y, { kind: 'node', id })
    } else if (headEl !== null) {
      menuAnchor = headEl
      openMenu(x, y, { kind: 'frame', name: headEl.dataset.frame ?? '' })
    }
  }

  function setUnjoined(sessions: ReadonlyArray<PlanningSession>): void {
    lastUnjoined = sessions
    netBtn.textContent = `未入网${lastUnjoined.length > 0 ? `(${String(lastUnjoined.length)})` : ''}`
    netBtn.disabled = lastUnjoined.length === 0
    netBtn.setAttribute('aria-disabled', String(lastUnjoined.length === 0))
    if (lastUnjoined.length === 0) closeNetMenu()
  }

  return {
    menuItem,
    isMenuOpen: () => menu !== null,
    isDialogOpen: () => dialog !== null,
    closeMenu,
    openMenu,
    contextMenuAt,
    openNameDialog,
    startCreateFromSelection,
    toggleNetMenu,
    setUnjoined,
  }
}
