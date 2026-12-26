// @vitest-environment jsdom
/**
 * The page's popovers, drawer and Escape:
 * - the 未入网 menu and the 节点 list open below their buttons and inside the window, and leave no listener behind;
 * - on a narrow screen the side drawer closes by its button, by a tap beside it and by Escape;
 * - Escape closes one thing at a time, what lies on top first, and never takes a key from a field;
 * - what was written and not sent is there again, and the focus goes back to where it came from.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPlanningView, type PlanningInput } from '../src/planning-view.ts'
import { createWorkbench, type StateBody } from '../src/workbench.ts'
import { createScopeHintsChip } from '../src/scope-hints-chip.ts'

const mounted: Array<() => void> = []
afterEach(() => {
  while (mounted.length > 0) (mounted.pop() as () => void)()
  vi.restoreAllMocks()
})

const PLANNING_INPUT: PlanningInput = {
  sessions: [
    { id: 's1', label: 'alpha', team: 'dsh/11111111', joined: false, live: true },
    { id: 's2', label: 'beta', team: 'dsh/22222222', joined: true, live: true },
  ],
  teams: [{ name: 'core', team: 'dsh/canvas/core', members: [{ id: 's2' }] }],
  peerCount: 0,
}

describe('popovers of the top toolbar', () => {
  it('未入网 dropdown opens below a top toolbar trigger, clamps left >= 8, and does not leak document listeners', () => {
    const addSpy = vi.spyOn(document, 'addEventListener')
    const v = createPlanningView({
      onDirty: vi.fn(),
      onLampClick: vi.fn(),
      onCanvasAction: vi.fn(async () => true),
      now: () => 10_000,
      viewSize: () => ({ w: 1200, h: 800 }),
    })
    document.body.appendChild(v.root)
    mounted.push(() => { v.root.remove() })
    v.reconcile(PLANNING_INPUT)

    const netBtn = v.root.querySelector<HTMLButtonElement>('.p-netbtn')!
    vi.spyOn(netBtn, 'getBoundingClientRect').mockReturnValue({
      top: 22, bottom: 50, left: 2, right: 80, width: 78, height: 28, x: 2, y: 22, toJSON: () => ({}),
    })

    const beforeAdds = addSpy.mock.calls.filter(([type]) => type === 'pointerdown').length
    netBtn.click()
    const menu = v.root.querySelector<HTMLElement>('.p-netmenu')!
    expect(menu).not.toBeNull()
    expect(parseFloat(menu.style.top)).toBeGreaterThanOrEqual(56)
    expect(parseFloat(menu.style.left)).toBeGreaterThanOrEqual(8)

    // Toggle closed and open multiple times: zero extra document pointerdown listeners.
    netBtn.click()
    netBtn.click()
    netBtn.click()
    netBtn.click()
    const afterAdds = addSpy.mock.calls.filter(([type]) => type === 'pointerdown').length
    expect(afterAdds).toBe(beforeAdds)
  })

  it('a popover too large for what is left of the window moves in from the side, and scrolls rather than cover its button', () => {
    const v = createPlanningView({
      onDirty: vi.fn(),
      onLampClick: vi.fn(),
      onCanvasAction: vi.fn(async () => true),
      now: () => 10_000,
      viewSize: () => ({ w: 320, h: 700 }),
    })
    document.body.appendChild(v.root)
    mounted.push(() => { v.root.remove() })
    v.reconcile(PLANNING_INPUT)

    const nodesBtn = v.root.querySelector<HTMLButtonElement>('.p-nodebtn')!
    vi.spyOn(nodesBtn, 'getBoundingClientRect').mockReturnValue({
      top: 22, bottom: 50, left: 260, right: 310, width: 50, height: 28, x: 260, y: 22, toJSON: () => ({}),
    })
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(300)
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(396)
    const origW = window.innerWidth, origH = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { value: 320, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 460, configurable: true })
    try {
      nodesBtn.click()
      const panel = v.root.querySelector<HTMLElement>('.p-nodelist')!
      expect(panel).not.toBeNull()
      expect([panel.style.left, panel.style.top, panel.style.getPropertyValue('--room')]).toEqual(['12px', '56px', '396px']) // the button ends at 50 in a window of 320 by 460
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: origW, configurable: true })
      Object.defineProperty(window, 'innerHeight', { value: origH, configurable: true })
    }
  })
})

describe('the side drawer and the card on the right', () => {
  const STATE: StateBody = {
    version: '0.8.24',
    sessions: [{ id: 's1', label: 'alpha', team: 'dsh/11111111', joined: true, live: true }, { id: 's2', label: 'beta', team: 'dsh/22222222', joined: true, live: true }],
    canvas: { teams: [{ name: 'core', team: 'dsh/canvas/core', members: [{ id: 's1', live: true, joined: true }] }] },
  }

  function mountWb(board: HTMLElement | false = false, activate = vi.fn()) {
    const wb = createWorkbench({
      ...(board === false ? {} : { board: { root: board, activate, deactivate: vi.fn(), available: () => true } }),
      now: () => 10_000,
      abandon: vi.fn(async () => true),
      canvasOp: vi.fn(async () => true),
      copy: vi.fn(async () => true),
      dispatchQuick: vi.fn(async () => ({ ok: true, task_id: 'direct-0a1b2c3d' })),
      sessionLog: vi.fn(async () => ({ ok: true, messages: [] })),
      ownerSettingsRead: vi.fn(async () => ({ ok: true, seatNames: {}, teamScope: true, announce: false })),
      ownerSettingsWrite: vi.fn(async () => ({ ok: true })),
    })
    document.body.appendChild(wb.root)
    mounted.push(() => { wb.dispose(); wb.root.remove() })
    wb.update(STATE)
    return wb
  }

  const wide = (width: number): void => {
    const before = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { value: width, configurable: true })
    mounted.push(() => { Object.defineProperty(window, 'innerWidth', { value: before, configurable: true }) })
  }

  it('on a narrow screen the side drawer closes by a tap beside it, its button and Escape', () => {
    wide(820)
    const wb = mountWb()
    const menuBtn = wb.root.querySelector<HTMLButtonElement>('[data-testid="wb-menu"]')!
    const scrim = wb.root.querySelector<HTMLElement>('.wb-rail-scrim')!
    const closeBtn = wb.root.querySelector<HTMLButtonElement>('.wb-rail-close')!

    expect(menuBtn.getAttribute('aria-expanded')).toBe('false')
    menuBtn.click()
    expect(wb.root.classList.contains('is-rail-open')).toBe(true)
    expect(menuBtn.getAttribute('aria-expanded')).toBe('true')

    scrim.click()
    expect(wb.root.classList.contains('is-rail-open')).toBe(false)
    expect(menuBtn.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(menuBtn)

    menuBtn.click()
    closeBtn.click()
    expect(wb.root.classList.contains('is-rail-open')).toBe(false)
    expect(document.activeElement).toBe(menuBtn)

    menuBtn.click()
    expect(document.activeElement).toBe(closeBtn) // the drawer lies over ☰
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(wb.root.classList.contains('is-rail-open')).toBe(false)
    expect(document.activeElement).toBe(menuBtn)
  })

  it('Escape closes owner settings inspector and restores focus to owner button; rail toggle syncs aria-expanded', () => {
    const wb = mountWb()
    const ownerBtn = wb.root.querySelector<HTMLButtonElement>('[data-testid="wb-owner-btn"]')!
    const railToggle = wb.root.querySelector<HTMLButtonElement>('[data-testid="wb-rail-toggle"]')!

    expect(railToggle.getAttribute('aria-expanded')).toBe('true')
    railToggle.click()
    expect(railToggle.getAttribute('aria-expanded')).toBe('false')
    railToggle.click()
    expect(railToggle.getAttribute('aria-expanded')).toBe('true')

    ownerBtn.click()
    expect(ownerBtn.getAttribute('aria-expanded')).toBe('true')
    expect(wb.root.querySelector('.wb-inspector')!.classList.contains('is-open')).toBe(true)

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(ownerBtn.getAttribute('aria-expanded')).toBe('false')
    expect(wb.root.querySelector('.wb-inspector')!.classList.contains('is-open')).toBe(false)
    expect(document.activeElement).toBe(ownerBtn)
  })

  /** Presses Escape there; whether somebody took the key (a field's own use of it then stays out). */
  const escape = (at: EventTarget): boolean => {
    const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    at.dispatchEvent(ev)
    return ev.defaultPrevented
  }
  const isOpen = (wb: ReturnType<typeof mountWb>, what: string): boolean => wb.root.querySelector(what)!.classList.contains('is-open')
  const pick = (wb: ReturnType<typeof mountWb>, label: string): void => [...wb.root.querySelectorAll<HTMLElement>('.wb-item-label')].find(x => x.textContent!.includes(label))!.click()

  it('Escape in a field is the field\'s: what is being written in the card stays, and the search clears itself', () => {
    const wb = mountWb()
    pick(wb, 'core')
    const words = (): HTMLTextAreaElement => wb.root.querySelector<HTMLTextAreaElement>('.wb-inspector .wb-dispatch-text')!
    words().focus()
    words().value = '半句话'
    expect(escape(words())).toBe(false)
    expect(isOpen(wb, '.wb-inspector')).toBe(true)
    expect(words().value).toBe('半句话')

    const find = wb.root.querySelector<HTMLInputElement>('input.wb-search')!
    find.focus()
    expect(escape(find)).toBe(false)
    expect(isOpen(wb, '.wb-inspector')).toBe(true)

    expect(escape(document.body)).toBe(true)
    expect(isOpen(wb, '.wb-inspector')).toBe(false)
  })

  it('on a wide screen, where the rail is no drawer, Escape closes the card at once after a jump to the ledger', () => {
    wide(1366)
    const wb = mountWb(document.createElement('div'))
    wb.update({ ...STATE, tasksDead: [{ taskId: 'direct-dead01', team: 'dsh/11111111', peer: 'local', startedAt: 0, deadAt: 9_000, reason: 'unconsumed', brief: '旧任务' }] })
    pick(wb, 'core')
    const go = [...wb.root.querySelectorAll('button')].find(b => b.textContent === '去台账')!
    go.focus()
    go.click()
    expect(document.activeElement!.id).toBe('wb-tab-ledger') // the tab with the button is out of sight
    escape(document.body)
    expect(isOpen(wb, '.wb-inspector')).toBe(false)
  })

  it('a header count leads to its rows also when the rail is folded away', () => {
    wide(1366)
    const board = document.createElement('div'), activate = vi.fn()
    const wb = mountWb(board, activate)
    wb.update({ ...STATE, tasksDead: [{ taskId: 'direct-dead01', team: 'dsh/11111111', peer: 'local', startedAt: 0, deadAt: 9_000, reason: 'unconsumed', brief: '旧任务' }] })
    const fold = wb.root.querySelector<HTMLButtonElement>('[data-testid="wb-rail-toggle"]')!
    const pill = [...wb.root.querySelectorAll<HTMLButtonElement>('.wb-alert')].find(b => b.textContent!.startsWith('死信'))!
    expect(readFileSync('src/workbench.css', 'utf8')).toMatch(/\n\.wb-rail-toggle\{display:inline-flex/) // a round button is hidden unless its own rule shows it
    expect(readFileSync('src/workbench.css', 'utf8')).toMatch(/\n\.wb\.is-rail-collapsed \.wb-body\{grid-template-columns:minmax\(0,1fr\)\}/) // the board would stand in the narrow column the rail left
    fold.click()
    expect([wb.root.classList.contains('is-rail-collapsed'), fold.getAttribute('aria-expanded')]).toEqual([true, 'false'])
    activate.mockClear()
    pill.focus()
    pill.click()
    expect([wb.root.classList.contains('is-rail-collapsed'), fold.getAttribute('aria-expanded'), document.activeElement!.id]).toEqual([false, 'true', 'wb-tab-ledger'])
    expect(activate).toHaveBeenCalledTimes(1) // the board is as wide as the rail left it: it measures itself again
    pill.focus()
    pill.click()
    expect([document.activeElement, activate.mock.calls.length]).toEqual([pill, 1]) // nothing to unfold: the focus stays
  })

  it('one Escape closes one thing: the conversation first, then the card behind it', () => {
    const wb = mountWb()
    pick(wb, 'core')
    pick(wb, 'dsh/22222222')
    expect([isOpen(wb, '.wb-chat'), isOpen(wb, '.wb-inspector')]).toEqual([true, true])
    escape(document.body)
    expect([isOpen(wb, '.wb-chat'), isOpen(wb, '.wb-inspector')]).toEqual([false, true])
    escape(document.body)
    expect([isOpen(wb, '.wb-chat'), isOpen(wb, '.wb-inspector')]).toEqual([false, false])
  })

  it('Escape on the board is the board\'s: a conversation stays open, and so does the card behind it', () => {
    const wb = mountWb(document.createElement('div'))
    pick(wb, 'core')
    pick(wb, 'dsh/22222222')
    escape(wb.root.querySelector('.wb-stage-board')!)
    expect([isOpen(wb, '.wb-chat'), isOpen(wb, '.wb-inspector')]).toEqual([true, true])
  })

  it('what the board has open or selected goes before the card: the 节点 list, also from its button, and the selection', () => {
    const v = createPlanningView({ onDirty: vi.fn(), onLampClick: vi.fn(), onCanvasAction: vi.fn(async () => true), now: () => 10_000, viewSize: () => ({ w: 1200, h: 800 }) })
    const wb = mountWb(v.root)
    v.reconcile(PLANNING_INPUT)
    pick(wb, 'core')

    const nodesBtn = v.root.querySelector<HTMLButtonElement>('.p-nodebtn')!
    nodesBtn.focus()
    nodesBtn.click()
    expect(escape(nodesBtn)).toBe(true)
    expect([v.root.querySelector('.p-nodelist'), isOpen(wb, '.wb-inspector')]).toEqual([null, true])
    expect(document.activeElement).toBe(nodesBtn)

    const node = v.root.querySelector<HTMLElement>('.p-node[data-id="s2"]')!
    node.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }))
    expect(node.classList.contains('selected')).toBe(true)
    escape(node)
    expect([node.classList.contains('selected'), isOpen(wb, '.wb-inspector')]).toEqual([false, true])
    const frame = v.root.querySelector<HTMLElement>('.p-frame-head')!
    frame.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', shiftKey: true, bubbles: true, cancelable: true }))
    expect(frame.getAttribute('aria-pressed')).toBe('true')
    escape(frame)
    expect([frame.getAttribute('aria-pressed'), isOpen(wb, '.wb-inspector')]).toEqual(['false', true])
    escape(node)
    expect(isOpen(wb, '.wb-inspector')).toBe(false)
  })

  const planningIn = (onCanvasAction = vi.fn(async (_action: unknown) => true)): { v: ReturnType<typeof createPlanningView>; wb: ReturnType<typeof mountWb>; button(label: string): HTMLButtonElement } => {
    const v = createPlanningView({ onDirty: vi.fn(), onLampClick: vi.fn(), onCanvasAction, unloadedSessions: async () => [], now: () => 10_000, viewSize: () => ({ w: 1200, h: 800 }) })
    const wb = mountWb(v.root)
    v.reconcile(PLANNING_INPUT)
    return { v, wb, button: label => [...v.root.querySelectorAll('button')].find(b => b.textContent!.startsWith(label))! }
  }

  it('what is open on the board is shut before the card, wherever the focus is: in it, on the board, along its buttons, in the directory', () => {
    const { v, wb, button } = planningIn()
    const hints = createScopeHintsChip({ addMember: async () => true, joinNetwork: async () => true, notice: () => undefined })
    button('未入网').after(hints.el)
    hints.update([{ peer: 'http://10.0.0.2:13080', peerCanvas: 'peer/canvas/team-a', remote: 'peer/12345678', local: [{ id: 's1', handle: 'dsh/11111111', joined: true, canvases: [] }] }]) // nothing to choose in it
    pick(wb, 'core')
    const open = (): Element | null => v.root.querySelector('.p-menu, .p-dialog')
    for (const label of ['节点', '未入网', '协作提示', '建队']) {
      for (const at of [undefined, v.root, button('撤销'), document.body]) {
        button(label).focus()
        button(label).click()
        expect([label, open() !== null, button(label).getAttribute('aria-expanded')]).toEqual([label, true, label === '建队' ? null : 'true'])
        const from = at ?? open()!.querySelector<HTMLElement>('button, p')!
        from.focus()
        escape(from)
        expect([label, open(), button(label).getAttribute('aria-expanded'), isOpen(wb, '.wb-inspector'), document.activeElement]).toEqual([label, null, label === '建队' ? null : 'false', true, button(label)])
      }
    }
    // Two lie open, one on the other: one at a time.
    v.reconcile({ ...PLANNING_INPUT, sessions: [...PLANNING_INPUT.sessions, { id: 's3', label: 'gamma', team: 'dsh/33333333', joined: true, live: true }] })
    button('节点').click()
    expect(document.activeElement).toBe(v.root.querySelector('.p-nodesel')) // the list stands at the end of the page: its first field has the focus
    expect(button('入队▸').getAttribute('aria-expanded')).toBe('false')
    button('入队▸').click()
    expect([v.root.querySelectorAll('.p-menu').length, button('入队▸').getAttribute('aria-expanded'), document.activeElement!.textContent]).toEqual([2, 'true', 'core'])
    escape(document.body)
    expect([v.root.querySelectorAll('.p-menu').length, button('入队▸').getAttribute('aria-expanded'), isOpen(wb, '.wb-inspector')]).toEqual([1, 'false', true])
    expect(document.activeElement).toBe(button('入队▸'))
    escape(document.body)
    expect([open(), isOpen(wb, '.wb-inspector')]).toEqual([null, true])
    escape(document.body)
    expect(isOpen(wb, '.wb-inspector')).toBe(false)
  })

  it('popovers and dialogs of the board lie over the card and under the conversation', () => {
    const css = ['workbench', 'planning'].map(name => readFileSync(`src/${name}.css`, 'utf8')).join('\n')
    const layer = (rule: string): number => Number(new RegExp(`\\n${rule}\\{[^}]*z-index:(\\d+)`).exec(css)![1])
    for (const rule of ['#dsh-plan \\.p-menu', '#dsh-plan \\.p-dialog']) {
      expect(layer(rule)).toBeGreaterThan(layer('\\.wb-inspector'))
      expect(layer(rule)).toBeLessThan(layer('\\.wb-chat'))
    }
    const px = (rule: RegExp): number => Number(rule.exec(css)![1])
    expect(px(/:has\(>\.wb-chat\.is-open\) \.p-dialog\{padding-right:(\d+)px\}/)).toBeGreaterThan(px(/\n\.wb-chat\{[^}]*?right:(\d+)px/) + px(/\n\.wb-chat\{[^}]*?width:(\d+)px/)) // a dialog stands beside it
  })

  it('a key held down counts once: it does not press a button again, nor what the first press opened, nor asks again what the host refused', async () => {
    const left = vi.fn(async (_action: unknown) => false)
    const { v, button } = planningIn(left)
    /** Whether somebody took the key: the browser presses the button unless it is prevented. */
    const taken = (key: string, at: Element, repeat: boolean): boolean => {
      const ev = new KeyboardEvent('keydown', { key, repeat, bubbles: true, cancelable: true })
      at.dispatchEvent(ev)
      return ev.defaultPrevented
    }
    const head = v.root.querySelector<HTMLElement>('.p-frame-head')!
    for (const key of ['Enter', ' ']) {
      expect([taken(key, button('建队'), false), taken(key, button('建队'), true)]).toEqual([false, true])
      taken(key, head, true)
      expect(v.root.querySelector('.p-menu')).toBeNull()
      taken(key, head, false)
      expect(document.activeElement!.getAttribute('role')).toBe('menuitem')
      expect(taken(key, document.activeElement!, true)).toBe(true)
      escape(document.activeElement!)
    }
    const seat = v.root.querySelector<HTMLElement>('.p-node[data-id="s2"]')!
    seat.focus()
    for (const repeat of [false, true]) taken(' ', seat, repeat)
    expect(seat.classList.contains('selected')).toBe(true) // picked, not picked and let go again
    for (const key of ['Delete', 'Backspace']) for (const repeat of [false, true, true]) { taken(key, seat, repeat); await new Promise(answered => setTimeout(answered)) }
    expect(left.mock.calls).toEqual([1, 2].map(() => [{ type: 'remove-member', team: 'core', ids: ['s2'] }]))
  })

  it('a key held down goes on where it writes or turns pages: lines and spaces in a field, pages of whatever scrolls, steps by an arrow', () => {
    const { wb, button } = planningIn()
    /** The first press at `from`, held until the focus is at `at`. */
    const goesOn = (key: string, at: Element, from = at): boolean => {
      from.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
      const heard = vi.fn()
      wb.root.addEventListener('keydown', heard, { once: true })
      at.dispatchEvent(new KeyboardEvent('keydown', { key, repeat: true, bubbles: true, cancelable: true }))
      wb.root.removeEventListener('keydown', heard)
      return heard.mock.calls.length === 1
    }
    const [area, line, box] = (['textarea', 'input', 'div'] as const).map(tag => wb.root.appendChild(document.createElement(tag))) as [Element, Element, Element]
    const inFields = ([['Enter', area], [' ', area], [' ', line], ['Backspace', area], ['Delete', line]] as const).map(([key, at]) => goesOn(key, at))
    expect([inFields, goesOn('ArrowDown', button('建队'))]).toEqual([[true, true, true, true, true], true])
    for (const at of [box, ...wb.root.querySelectorAll('.wb-chat-thread, .wb-tabpanel')]) expect([at.className, goesOn(' ', at)]).toEqual([at.className, true]) // a scrolling box can have the focus itself
    expect(goesOn('Enter', line)).toBe(false) // in one line it writes nothing: it would send the line again
    // Where the first press only brought the focus it writes nothing, turns no page and takes nothing away; an arrow goes on, from item to item.
    const other = wb.root.appendChild(document.createElement('div'))
    expect((['Enter', ' ', 'Delete', 'Backspace', 'ArrowDown'] as const).map(key => goesOn(key, area, other))).toEqual([false, false, false, false, true])
    expect(goesOn(' ', box, other)).toBe(false)
  })

  it('a key that an input method takes is no command: no team of half a name, nothing shut, nothing cleared', () => {
    const asked = vi.fn(async () => true)
    const { v, wb, button } = planningIn(asked)
    const press = (at: Element, key: string, how: KeyboardEventInit = {}): boolean => {
      const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...how })
      at.dispatchEvent(ev)
      return ev.defaultPrevented
    }
    button('建队').click()
    const dialog = v.root.querySelector<HTMLElement>('.p-dialog')!, name = dialog.querySelector<HTMLInputElement>('.p-dialog-input')!
    dialog.querySelector<HTMLInputElement>('input[type=checkbox]')!.click()
    name.value = 'heduizu'
    const search = wb.root.querySelector<HTMLInputElement>('.wb-search')!
    search.value = 'caigou'
    for (const taken of [{ isComposing: true }, { keyCode: 229 }]) for (const key of ['Enter', 'Escape']) expect([press(name, key, taken), press(search, key, taken)]).toEqual([false, key === 'Escape']) // the word gets it; on Escape the browser would empty a search field as well
    expect([asked.mock.calls.length, dialog.isConnected, search.value]).toEqual([0, true, 'caigou'])
    press(search, 'Escape')
    expect(search.value).toBe('')
    name.value = '核对组'
    expect([press(name, 'Enter'), asked.mock.calls.length]).toEqual([true, 1])
  })

  it('on a narrow screen the way to the ledger opens the drawer and has the focus there; a workbench that is gone takes no key', () => {
    wide(800)
    const wb = mountWb(document.createElement('div'))
    wb.update({ ...STATE, tasksDead: [{ taskId: 'direct-dead01', team: 'dsh/11111111', peer: 'local', startedAt: 0, deadAt: 9_000, reason: 'unconsumed', brief: '旧任务' }] })
    pick(wb, 'core')
    ;[...wb.root.querySelectorAll('button')].find(b => b.textContent === '去台账')!.click()
    expect([wb.root.classList.contains('is-rail-open'), document.activeElement!.id]).toEqual([true, 'wb-tab-ledger'])
    wb.dispose()
    escape(document.body)
    expect([wb.root.classList.contains('is-rail-open'), isOpen(wb, '.wb-inspector')]).toEqual([true, true])
  })

  it('on a narrow screen the drawer lies over the conversation and closes first; the focus goes back to ☰, for its row is out of sight', () => {
    wide(800)
    const wb = mountWb()
    const menuBtn = wb.root.querySelector<HTMLButtonElement>('[data-testid="wb-menu"]')!
    const shown = (): boolean[] => [wb.root.classList.contains('is-rail-open'), isOpen(wb, '.wb-chat')]
    menuBtn.click()
    pick(wb, 'dsh/22222222')
    expect(shown()).toEqual([false, true])
    menuBtn.click()
    expect(shown()).toEqual([true, true])
    escape(document.activeElement!)
    expect(shown()).toEqual([false, true])
    wb.root.querySelector<HTMLButtonElement>('.wb-chat-close')!.focus()
    escape(document.activeElement!)
    expect(shown()).toEqual([false, false])
    expect(document.activeElement).toBe(menuBtn)

    menuBtn.click()
    pick(wb, 'core')
    wb.root.querySelector<HTMLButtonElement>('.wb-inspector .wb-member-remove')!.focus()
    escape(document.activeElement!)
    expect(isOpen(wb, '.wb-inspector')).toBe(false)
    expect(document.activeElement).toBe(menuBtn)
  })

  it('the owner\'s settings lie over the card: Escape and their ✕ bring it back', async () => {
    const wb = mountWb()
    const ownerBtn = wb.root.querySelector<HTMLButtonElement>('[data-testid="wb-owner-btn"]')!
    const head = (): string => wb.root.querySelector('.wb-inspector')!.textContent!
    pick(wb, 'core')
    for (const leave of [() => { escape(document.body) }, () => { wb.root.querySelector<HTMLButtonElement>('[aria-label="关闭主人设置"]')!.click() }]) {
      ownerBtn.click()
      await vi.waitFor(() => expect(head()).toContain('团队范围'))
      expect(head()).not.toContain('Canvas 队')
      expect([...wb.root.querySelectorAll('.wb-inspector-title, .wb-inspector [aria-label^="关闭"]')].map(e => e.getAttribute('aria-label') ?? e.textContent)).toEqual(['主人设置', '关闭主人设置'])
      leave()
      expect([isOpen(wb, '.wb-inspector'), head().includes('Canvas 队'), ownerBtn.getAttribute('aria-expanded')]).toEqual([true, true, 'false'])
      expect(document.activeElement).toBe(ownerBtn)
    }
    escape(document.body)
    expect(isOpen(wb, '.wb-inspector')).toBe(false)
  })

  it('what is written in 快派 and not sent yet stays with its team, whatever closes the card; once sent, the card opens fresh', async () => {
    const wb = mountWb()
    wb.update({ ...STATE, canvas: { teams: [...STATE.canvas!.teams!, { name: 'ops', team: 'dsh/canvas/ops', members: [{ id: 's2', live: true, joined: true }] }] } })
    const words = (): HTMLTextAreaElement => wb.root.querySelector<HTMLTextAreaElement>('.wb-inspector .wb-dispatch-text')!
    pick(wb, 'core')
    words().value = '半句话'
    const send = wb.root.querySelector<HTMLButtonElement>('.wb-inspector .wb-dispatch-submit')!
    send.focus()
    escape(send)
    expect(isOpen(wb, '.wb-inspector')).toBe(false)
    pick(wb, 'core')
    expect(words().value).toBe('半句话')
    wb.root.querySelector<HTMLButtonElement>('[aria-label="关闭详情"]')!.click()
    pick(wb, 'ops')
    expect(words().value).toBe('')
    pick(wb, 'core')
    expect(words().value).toBe('半句话')

    wb.root.querySelector<HTMLFormElement>('.wb-inspector .wb-dispatch-form')!.requestSubmit()
    const note = (): string => wb.root.querySelector('.wb-inspector .wb-dispatch-note')!.textContent!
    await vi.waitFor(() => expect(note()).toContain('已派发'))
    escape(document.body)
    pick(wb, 'core')
    expect([words().value, note()]).toEqual(['', ''])
  })
})

describe('a key held down', () => {
  const area = (root: Element): HTMLTextAreaElement => root.querySelector<HTMLTextAreaElement>('.wb-dispatch-text')!
  const enter = (at: HTMLElement, repeat: boolean): boolean => at.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, repeat }))

  it.each(['快派', 'the conversation'])('sends once from %s, also when it is refused, and writes no new line', async where => {
    const dispatchQuick = vi.fn(async () => ({ ok: false, error: '该队里没有会话' }))
    const wb = createWorkbench({ now: () => 10_000, abandon: vi.fn(async () => true), canvasOp: vi.fn(async () => true), copy: vi.fn(async () => true), dispatchQuick })
    document.body.appendChild(wb.root)
    mounted.push(() => { wb.dispose(); wb.root.remove() })
    wb.update({ sessions: [{ id: 's1', label: 'alpha', team: 'dsh/11111111', joined: true, live: true }], canvas: { teams: [{ name: 'core', team: 'dsh/canvas/core', members: [{ id: 's1', live: true, joined: true }] }] } })
    ;[...wb.root.querySelectorAll<HTMLElement>('.wb-item-label')].find(x => x.textContent!.includes(where === '快派' ? 'core' : 'dsh/11111111'))!.click()
    const box = area(wb.root.querySelector(where === '快派' ? '.wb-inspector' : '.wb-chat')!)
    box.value = '对一下账'
    enter(box, false)
    await vi.waitFor(() => expect(box.closest('.wb-inspector, .wb-chat')!.textContent).toContain('该队里没有会话'))
    expect(box.value).toBe('对一下账') // refused: the words are back, and the key is still down
    expect(enter(box, true)).toBe(false)
    expect(dispatchQuick).toHaveBeenCalledTimes(1)
    enter(box, false)
    expect(dispatchQuick).toHaveBeenCalledTimes(2)
  })
})

describe('style sheets', () => {
  it('uses defined tokens in planning.css and workbench.css and declares reduced-motion in workbench.css', () => {
    const planningCss = readFileSync(resolve(process.cwd(), 'src/planning.css'), 'utf8')
    const workbenchCss = readFileSync(resolve(process.cwd(), 'src/workbench.css'), 'utf8')
    expect(planningCss).not.toContain('var(--live')
    expect(planningCss).toContain('.prio.lnk-linked{color:var(--edge-live)')
    expect(workbenchCss).not.toContain('var(--accent')
    expect(workbenchCss).toContain('--n-surface-2:')
    expect(workbenchCss).toContain('@media (prefers-reduced-motion: reduce)')
    expect(workbenchCss).toContain('.nexus-keygate{')
  })
})
