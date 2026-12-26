// @vitest-environment jsdom
/**
 * Node list drawer + teamed-only canvas (network-membership-display ruling):
 * the canvas holds teamed nodes only; teamless joined, unjoined, and each
 * peer's published nodes are managed from the 节点 panel with its host
 * selector. Covers the three local groups, the remote read-only view, and
 * the join/leave/入队 gestures emitted through the canvas action channel.
 */
import { readFileSync, existsSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { createPlanningView, type PlanningInput } from '../src/planning-view.ts'
import type { CanvasAction } from '../src/canvas-ops.ts'

const sessions = [
  // Sits in the canvas team below.
  { id: 't1', label: 'T1', team: 'dsh/t1111111', name: 'teamed-one', joined: true, live: true },
  // Joined but teamless: no canvas card, the 未组队 group carries it.
  { id: 'u1', label: 'U1', team: 'dsh/u1111111', name: 'unteamed-one', joined: true, live: true },
  // Never joined: the 未入网 group with its 入网 gesture.
  { id: 'n1', label: 'N1', team: 'dsh/n1111111', name: 'never-joined', joined: false, live: true },
]
const input: PlanningInput = {
  sessions,
  teams: [{ name: 'alpha', team: 'dsh/canvas/alpha', members: [{ id: 't1' }] }],
  peerCount: 1,
  peers: [{ url: 'http://10.20.30.10:13080', score: 0.9 }],
  remoteTeams: [
    { team: 'peer/bb22cc33', name: 'remote-teamed', via: 'http://10.20.30.10:13080', origin: 'sess-156 (10.20.30.10)' },
    { team: 'peer/dd44ee55', name: 'remote-teameless', via: 'http://10.20.30.10:13080', origin: 'sess-156 (10.20.30.10)' },
  ],
}

function view(holdWire = false) {
  const actions: CanvasAction[] = []
  let release: ((ok: boolean) => void) | undefined
  const v = createPlanningView({
    onDirty: vi.fn(),
    onLampClick: vi.fn(),
    onCanvasAction: (a) => {
      actions.push(a)
      if (!holdWire) return Promise.resolve(true)
      return new Promise<boolean>((resolve) => { release = resolve })
    },
    viewSize: () => ({ w: 1000, h: 800 }),
  })
  document.body.appendChild(v.root)
  return { v, actions }
}

function openPanel(v: ReturnType<typeof view>['v']): HTMLElement {
  const btn = Array.from(v.root.querySelectorAll<HTMLButtonElement>('.p-toolbar button'))
    .find(b => b.textContent === '节点')!
  btn.click()
  const panel = v.root.querySelector<HTMLElement>('.p-nodelist')
  expect(panel).not.toBeNull()
  return panel!
}

describe('teamed-only canvas + node list drawer', () => {
  it('the panel column is pinned to the panel width, so a long name truncates and the row buttons stay in view', () => {
    // .p-menu is a grid; an auto column sizes to the rows' max-content (a long session title plus its tag and buttons),
    // widening the rows past the 340px panel and scrolling 入队/退网/入网 out of sight (owner report, 2026-11-07).
    const css = readFileSync(['src/planning.css', 'nexus-stage/src/planning.css'].find(f => existsSync(f))!, 'utf8')
    const rule = /#dsh-plan \.p-nodelist\{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(rule).toContain('max-width:340px')
    expect(rule.replace(/\/\*[\s\S]*?\*\//g, '')).toMatch(/grid-template-columns:minmax\(0,\s*1fr\)/)
    // and the name is the part that gives way
    expect(/#dsh-plan \.p-nodename\{[^}]*min-width:0[^}]*text-overflow:ellipsis/.test(css)).toBe(true)
  })

  it('tells a session that sleeps from a cold one where its dot is pointed at', () => {
    const { v } = view()
    const [teamed, unteamed, never] = sessions as [typeof sessions[number], typeof sessions[number], typeof sessions[number]]
    v.reconcile({ ...input, sessions: [{ ...teamed, live: false, asleepSince: new Date(2026, 11, 22, 9, 5).getTime() }, { ...unteamed, live: false }, never] })
    const dots = Object.fromEntries([...openPanel(v).querySelectorAll('.p-noderow')].map(row => {
      const dot = row.querySelector<HTMLElement>('.p-nodedot')!
      return [row.querySelector('.p-nodename')!.textContent, [dot.className, dot.title]]
    }))
    expect(dots).toEqual({
      'teamed-one': ['p-nodedot cold', '睡着（12月22日 09:05 起），有活或有人找就醒'], 'unteamed-one': ['p-nodedot cold', '冷会话'], 'never-joined': ['p-nodedot off', ''],
    })
  })

  it('all local groups and remote host groups render hostile names only as text after refresh', () => {
    const { v } = view()
    const hostile = '<img src=x onerror=alert(1)>'
    const data = { ...input, sessions: sessions.map(row => ({ ...row, name: hostile })), remoteTeams: input.remoteTeams!.map(row => ({ ...row, name: hostile })) }
    v.reconcile(data)
    let panel = openPanel(v)
    const check = (expected: number) => {
      const names = [...panel.querySelectorAll('.p-nodename')]
      expect(names).toHaveLength(expected)
      for (const name of names) { expect(name.textContent).toBe(hostile); expect(name.children).toHaveLength(0) }
      expect(panel.querySelector('img')).toBeNull()
    }
    check(3)
    v.reconcile(data); panel = v.root.querySelector('.p-nodelist')!; check(3)
    const select = panel.querySelector('select')!
    select.value = '10.20.30.10:13080'; select.dispatchEvent(new Event('change'))
    panel = v.root.querySelector('.p-nodelist')!; check(2)
    v.reconcile(data); panel = v.root.querySelector('.p-nodelist')!; check(2)
    v.root.remove()
  })
  it('unteamed joined sessions earn no canvas card; canvas members do', () => {
    const { v } = view()
    v.reconcile(input)
    expect(v.root.querySelector('.p-node[data-id="t1"]')).not.toBeNull()
    expect(v.root.querySelector('.p-node[data-id="u1"]')).toBeNull()
    expect(v.root.querySelector('.p-node[data-id="n1"]')).toBeNull()
  })

  it('the panel groups local sessions: 未组队 carries the 无网络能力 tag, 未入网 offers 入网, 已组队 offers 定位', () => {
    const { v, actions } = view()
    v.reconcile(input)
    const panel = openPanel(v)
    const text = panel.textContent ?? ''
    expect(text).toContain('未组队 (1)')
    expect(text).toContain('无网络能力')
    expect(text).toContain('unteamed-one')
    expect(text).toContain('未入网 (1)')
    expect(text).toContain('never-joined')
    expect(text).toContain('已组队 (1)')
    expect(text).toContain('teamed-one')
    // 入网 gesture emits the network join action for the unjoined session.
    const joinBtn = Array.from(panel.querySelectorAll<HTMLButtonElement>('.p-listbtn'))
      .find(b => b.textContent === '入网')!
    joinBtn.click()
    expect(actions).toEqual([{ type: 'join-network', id: 'n1' }])
  })

  it('退网 on a teamless joined session emits leave-network', () => {
    const { v, actions } = view()
    v.reconcile(input)
    const panel = openPanel(v)
    const leaveBtn = Array.from(panel.querySelectorAll<HTMLButtonElement>('.p-listbtn'))
      .find(b => b.textContent === '退网')!
    leaveBtn.click()
    expect(actions).toEqual([{ type: 'leave-network', id: 'u1' }])
  })

  it('入队▸ drills into existing canvas teams plus 新团队…', () => {
    const { v, actions } = view()
    v.reconcile(input)
    const panel = openPanel(v)
    const joinBtn = Array.from(panel.querySelectorAll<HTMLButtonElement>('.p-listbtn'))
      .find(b => b.textContent === '入队▸')!
    joinBtn.click()
    const menu = v.root.querySelector<HTMLElement>('.p-menu[role=menu]')!
    expect(menu.textContent).toContain('alpha')
    expect(menu.textContent).toContain('新团队…')
    const alphaItem = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role=menuitem]'))
      .find(b => b.textContent === 'alpha')!
    alphaItem.click()
    expect(actions).toEqual([{ type: 'add-member', team: 'alpha', ids: ['u1'] }])
  })

  it('the host selector switches to a peer view: one read-only list, no team claim', () => {
    const { v } = view()
    v.reconcile(input)
    const panel = openPanel(v)
    const sel = panel.querySelector<HTMLSelectElement>('.p-nodesel')!
    const values = Array.from(sel.options).map(o => o.value)
    expect(values).toContain('10.20.30.10:13080')
    sel.value = '10.20.30.10:13080'
    sel.dispatchEvent(new Event('change'))
    const text = panel.textContent ?? ''
    expect(text).toContain('remote-teamed')
    expect(text).toContain('remote-teameless')
    expect(text).toContain('远端会话 (2)')
    expect(text).toContain('只读')
    // A peer publishes no teams for its sessions: none is called teamless.
    expect(text).not.toContain('组队')
    expect(text).not.toContain('无网络能力')
    // Remote rows carry no gesture buttons.
    expect(panel.querySelector('.p-listbtn')).toBeNull()
  })

  it('the wheel scrolls the list that lies on the board, and zooms the board beside it', () => {
    const { v } = view(); v.reconcile(input)
    const panel = openPanel(v), zoom = () => /\d+%/.exec(v.root.querySelector('.p-toolbar')!.textContent!)![0], before = zoom()
    const turn = (at: Element) => { const event = new WheelEvent('wheel', { deltaY: 400, bubbles: true, cancelable: true }); at.dispatchEvent(event); return event.defaultPrevented }
    expect([turn(panel.querySelector('.p-noderow')!), zoom(), v.root.contains(panel)]).toEqual([false, before, true])
    expect(turn(v.root)).toBe(true); expect(zoom()).not.toBe(before)
  })

  it('sessions of a host that does not answer are not shown as live', () => {
    const { v } = view(); v.reconcile({ ...input, remoteTeams: [input.remoteTeams![0]!, { ...input.remoteTeams![1]!, unreachable: true }] })
    const panel = openPanel(v), sel = panel.querySelector<HTMLSelectElement>('.p-nodesel')!
    sel.value = '10.20.30.10:13080'; sel.dispatchEvent(new Event('change'))
    const dots = [...panel.querySelectorAll('.p-noderow')].map(row => { const dot = row.firstElementChild as HTMLElement; return [row.querySelector('.p-nodename')!.textContent, dot.className, dot.title] })
    expect(dots).toEqual([['remote-teamed', 'p-nodedot', ''], ['remote-teameless', 'p-nodedot cold', '对端未应答（显示的是最后已知状态）']])
  })

  it('an open panel follows the poll: a fresh join moves the row between groups', () => {
    const { v } = view()
    v.reconcile(input)
    const panel = openPanel(v)
    expect(panel.textContent).toContain('未入网 (1)')
    // Next poll: n1 joined and teamed — the groups re-derive.
    v.reconcile({
      ...input,
      sessions: [
        sessions[0]!,
        sessions[1]!,
        { ...sessions[2]!, joined: true },
      ],
      teams: [{ name: 'alpha', team: 'dsh/canvas/alpha', members: [{ id: 't1' }, { id: 'n1' }] }],
    })
    expect(panel.textContent).toContain('未入网 (0)')
    expect(panel.textContent).toContain('已组队 (2)')
  })

  it('an in-flight add-member keeps the joining node on the canvas across a racing poll (pendingTeams guard, review 201 hard item)', () => {
    // u1 starts joined-but-teamless: no canvas card under the teamed gate.
    const { v, actions } = view(true)
    v.reconcile(input)
    expect(v.root.querySelector('.p-node[data-id="u1"]')).toBeNull()
    // Hold the wire: the drawer's 入队 gesture applies optimistically and
    // pins the team's pending guard until we release. The optimistic seat
    // materializes u1 (write actions read and write memberships through
    // the node table) and earns its card in the same tick…
    const panel = openPanel(v)
    const joinBtn = Array.from(panel.querySelectorAll<HTMLButtonElement>('.p-listbtn'))
      .find(b => b.textContent === '入队▸')!
    joinBtn.click()
    const alphaItem = Array.from(v.root.querySelectorAll<HTMLElement>('.p-menu [role=menuitem]'))
      .find(b => b.textContent === 'alpha')!
    alphaItem.click()
    expect(actions).toEqual([{ type: 'add-member', team: 'alpha', ids: ['u1'] }])
    expect(v.root.querySelector('.p-node[data-id="u1"]')).not.toBeNull()
    // …and a poll lands BEFORE the wire settles: the stale payload has no
    // alpha membership for u1, but the pendingTeams guard keeps the
    // in-flight membership — the card must not pop off the canvas.
    v.reconcile(input)
    expect(v.root.querySelector('.p-node[data-id="u1"]')).not.toBeNull()
  })
})
