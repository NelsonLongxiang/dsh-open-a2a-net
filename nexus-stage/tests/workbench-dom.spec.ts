// @vitest-environment jsdom
/**
 * Workbench DOM behavior through the production seam (0.6.2 merged shell):
 * rail sections, the board stage vs the data stack, ledger rows with the
 * abandon action, the activity ring, derived plan actions, dispatch
 * drafting (input survives polls), the inspector overlay's text-only
 * rendering, and the responsive toggles (rail collapse / drawer).
 */
import { describe, expect, it, vi } from 'vitest'
import { createWorkbench, type StateBody, type WorkbenchDeps } from '../src/workbench.ts'

const NOW = 1_700_000_000_000

function bench(extra: Partial<WorkbenchDeps> = {}) {
  const abandon = vi.fn(async () => true)
  const copy = vi.fn(async (_text: string) => true)
  const canvasOp = vi.fn(async () => true)
  const dispatchQuick = vi.fn(async () => ({ ok: true, task_id: 'direct-qqqq1111' }))
  const sessionLog = vi.fn(async () => ({ ok: true, messages: [
    { role: 'user', text: '检查默认 profile 插件' },
    { role: 'assistant', text: '开始扫描插件列表' },
  ] }))
  const sessionLogList = vi.fn(async () => ({ ok: true, sessions: [
    // One row shadowing a network row (must be deduplicated) + one archived
    // row with no network presence (the 0.6.12 reachability fix).
    { id: 'session-11111111-aaaa', mtimeMs: NOW - 1_000, sizeBytes: 2048 },
    { id: 'session-99998888-archived', mtimeMs: NOW - 2_000, sizeBytes: 5_500_000 },
  ] }))
  // 0.6.15: the /a2a/log proxy — used by remote-row and peer chat faces.
  const remoteSessionLog = vi.fn(async (query: { team?: string; peer?: string; id?: string }) => {
    if (query.team !== undefined) {
      return { ok: true, messages: [
        { role: 'user', text: '评审一下这个 PR' },
        { role: 'assistant', text: '已读 diff，开始评审' },
      ] }
    }
    if (query.id !== undefined) {
      return { ok: true, messages: [{ role: 'assistant', text: '对端会话正文' }] }
    }
    return { ok: true, sessions: [
      { id: 'session-77777777-peer', mtimeMs: NOW - 3_000, sizeBytes: 4096 },
    ] }
  })
  const v = createWorkbench({ now: () => NOW, abandon, copy, canvasOp, dispatchQuick, sessionLog, sessionLogList, remoteSessionLog, ...extra })
  document.body.appendChild(v.root)
  return { v, abandon, copy, canvasOp, dispatchQuick, sessionLog, sessionLogList, remoteSessionLog }
}

const state: StateBody = {
  version: '0.6.2',
  sessions: [
    { id: 'session-11111111-aaaa', label: 'dsh-host-x-11111111', team: 'dsh/11111111', name: 'scout-01', live: true, joined: true, workspace: '/tmp/scout', canvasTeams: ['dsh/canvas/ygl'] },
    { id: 'session-22222222-bbbb', label: 'dsh-host-x-22222222', team: 'dsh/22222222', name: 'cold-02', live: false, joined: true },
  ],
  canvas: { teams: [{ name: 'ygl', team: 'dsh/canvas/ygl', members: [
    { id: 'session-11111111-aaaa', live: true },
    { id: 'nel157/a1b2c3d4', team: 'nel157/a1b2c3d4', remote: true },
  ] }] },
  peers: [{ url: 'http://10.20.30.11:13080', score: 687700 }],
  remote: [
    { team: 'dsh-host-ca0c0a8d', name: 'remote-host', origin: 'node 10.20.30.11', via: 'http://10.20.30.11:13080', canvasTeams: ['dsh/canvas/ygl'] },
    // gh#37: a zone/id8 HANDLE row (the only addable remote member shape);
    // the bare host row above must NOT appear in the member picker.
    { team: 'nel85/9abc1234', name: '测试席-远端', origin: 'node 10.20.30.13', via: 'http://10.20.30.13:13080' },
  ],
  activity: [
    { ts: NOW - 60_000, dir: 'out', team: 'dsh/11111111', peer: '10.20.30.11:13080', ok: true },
    { ts: NOW - 120_000, dir: 'in', team: 'dsh/22222222', peer: '10.20.30.11:13080', ok: false },
  ],
  inFlight: [{ team: 'dsh/11111111', peer: '10.20.30.11:13080', startedAt: NOW - 5_000 }],
  tasks: [
    { taskId: 'direct-aaaaaaaa', team: 'dsh/11111111', startedAt: NOW - 3_700_000, status: 'pending', direction: 'outbound', receiptExpected: true, settleable: false },
    { taskId: 'direct-bbbbbbbb', team: 'dsh/22222222', startedAt: NOW - 10_000, status: 'pending', receiptExpected: false, settleable: false },
  ],
  tasksStaleCount: 1,
  tasksDead: [{ taskId: 'direct-cccccccc', team: 'dsh/99999999', startedAt: NOW - 90_000_000, deadAt: NOW - 80_000_000, reason: 'stale TTL' }],
  archivedCount: 12,
  archivedSplit: { completed: 9, rejected: 1, failed: 1, abandoned: 1 },
  idempotency: { claimsFresh: 368, replays: 2, conflicts: 0 },
}

function text(node: Element | null | undefined): string {
  return node?.textContent ?? ''
}

describe('workbench rail sections', () => {
  it('owner seat editor requires explicit save and keeps draft input across state polls', async () => {
    const write = vi.fn(async () => ({ ok: true }))
    const { v } = bench({ ownerSettingsRead: async () => ({ ok: true, seatNames: {}, teamJoinAllowlist: [], teamScope: true, announce: true }), ownerSettingsWrite: write })
    v.update(state)
    ;(v.root.querySelector('.wb-owner-btn') as HTMLButtonElement).click()
    await vi.waitFor(() => expect(v.root.querySelector('[aria-label="人工席位名"]')).not.toBeNull())
    const input = v.root.querySelector('[aria-label="人工席位名"]') as HTMLInputElement
    input.value = '开发席'
    v.update(state)
    expect(v.root.querySelector('[aria-label="人工席位名"]')).toBe(input)
    expect(input.value).toBe('开发席')
    expect(write).not.toHaveBeenCalled()
    input.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(write).toHaveBeenCalledWith({ seatNames: { 'session-11111111-aaaa': '开发席' } }))
  })
  it('renders the directory groups with counts; peer hosts live on the 主机 tab only', () => {
    const { v } = bench()
    v.update(state)
    const heads = [...v.root.querySelectorAll('.wb-dir-head')].map(n => text(n))
    expect(heads.join('|')).toContain('本机会话 · 2')
    expect(heads.join('|')).toContain('1 在线 · 1 冷')
    expect(heads.join('|')).toContain('画布队 · 1')
    expect(heads.join('|')).toContain('远端节点 · 2')
    // 2026-10-23: the directory listed peer hosts twice (Peers + host rail).
    expect(heads.join('|')).not.toContain('Peers')
    const labels = [...v.root.querySelectorAll('.wb-directory .wb-item-label')].map(n => text(n))
    expect(labels).toContain('scout-01')
    expect(labels.some(l => l.includes('10.20.30.11:13080'))).toBe(false)
    // Live before cold, the cold row says so in its sub line.
    const subs = [...v.root.querySelectorAll('.wb-directory .wb-item-sub')].map(n => text(n))
    expect(subs.some(t => t.startsWith('冷 · '))).toBe(true)
    expect(labels.indexOf('scout-01')).toBeLessThan(labels.indexOf('cold-02'))
  })

  it('defaults to data mode without a board: panels stack in the stage, rail keeps the directory', () => {
    const { v } = bench()
    v.update(state)
    expect(v.mode()).toBe('data')
    expect(v.root.dataset.mode).toBe('data')
    const stack = v.root.querySelector('.wb-data')!
    expect(stack.classList.contains('is-hidden')).toBe(false)
    // The three panes live in the stage stack, not in the rail.
    for (const pane of [v.root.querySelector('.wb-pane')!]) {
      expect(pane.closest('.wb-stage')).not.toBeNull()
      expect(pane.closest('.wb-rail')).toBeNull()
    }
    const rail = v.root.querySelector('.wb-rail')!
    expect(rail.querySelectorAll('.wb-pane').length).toBe(0)
    // The directory tab stays in the rail in both modes; the moved panes'
    // tabs step aside so no tab opens an empty panel.
    expect(rail.querySelector('.wb-tabpanel[data-sec="directory"] .wb-directory')).not.toBeNull()
    for (const key of ['ledger', 'activity', 'plan', 'hosts']) {
      expect((rail.querySelector(`.wb-tab[data-sec="${key}"]`) as HTMLElement).hidden).toBe(true)
    }
    expect((rail.querySelector('.wb-tab[data-sec="directory"]') as HTMLElement).hidden).toBe(false)
  })
})

describe('workbench merged stage (canvas mode)', () => {
  function boardBench(available = true) {
    const boardRoot = document.createElement('div')
    boardRoot.dataset.board = 'plan'
    const activate = vi.fn()
    const deactivate = vi.fn()
    const v = createWorkbench({
      now: () => NOW, abandon: vi.fn(async () => true), copy: vi.fn(async () => true), canvasOp: vi.fn(async () => true),
      board: { root: boardRoot, activate, deactivate, available: () => available },
    })
    document.body.appendChild(v.root)
    return { v, boardRoot, activate, deactivate }
  }

  it('canvas mode is the default while the board is available: board fills the stage, panels ride the rail', () => {
    const { v, boardRoot, activate } = boardBench()
    v.update(state)
    expect(v.mode()).toBe('canvas')
    expect(v.root.dataset.mode).toBe('canvas')
    expect(activate).toHaveBeenCalledTimes(1)
    const boardPane = v.root.querySelector('.wb-stage-board')!
    expect(boardPane.classList.contains('is-hidden')).toBe(false)
    expect(v.root.contains(boardRoot)).toBe(true)
    // The three panes were re-parented into their rail sections.
    const rail = v.root.querySelector('.wb-rail')!
    // gh#20 W-C added the host rail pane (appended, existing order intact).
    expect(rail.querySelectorAll('.wb-pane').length).toBe(4)
    expect(v.root.querySelector('.wb-data')!.classList.contains('is-hidden')).toBe(true)
  })

  it('canvas face drop: board deactivates once, panes return to the stage stack', () => {
    let available = true
    const boardRoot = document.createElement('div')
    const activate = vi.fn()
    const deactivate = vi.fn()
    const v = createWorkbench({
      now: () => NOW, abandon: vi.fn(async () => true), copy: vi.fn(async () => true), canvasOp: vi.fn(async () => true),
      board: { root: boardRoot, activate, deactivate, available: () => available },
    })
    document.body.appendChild(v.root)
    v.update(state)
    available = false
    v.update({ ...state, canvas: undefined })
    expect(v.mode()).toBe('data')
    expect(deactivate).toHaveBeenCalledTimes(1)
    const rail = v.root.querySelector('.wb-rail')!
    expect(rail.querySelectorAll('.wb-pane').length).toBe(0)
    const stack = v.root.querySelector('.wb-data')!
    expect(stack.classList.contains('is-hidden')).toBe(false)
    // selectTab('board') while the face is down stays in data mode.
    v.selectTab('board')
    expect(v.mode()).toBe('data')
  })

  it('selectTab switches rail tabs; tabs follow WAI-ARIA and the arrow keys', () => {
    const { v } = boardBench()
    v.update(state)
    const tab = (key: string) => v.root.querySelector(`.wb-tab[data-sec="${key}"]`) as HTMLElement
    const panel = (key: string) => v.root.querySelector(`.wb-tabpanel[data-sec="${key}"]`) as HTMLElement
    v.selectTab('plan')
    expect(tab('plan').getAttribute('aria-selected')).toBe('true')
    expect(panel('plan').hidden).toBe(false)
    expect(panel('directory').hidden).toBe(true)
    expect(panel('plan').querySelector('.wb-pane')).not.toBeNull()
    // Roving tabindex + arrows: → from 待办 wraps to 目录, ← goes back.
    expect(tab('plan').tabIndex).toBe(0)
    expect(tab('directory').tabIndex).toBe(-1)
    tab('plan').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    expect(tab('directory').getAttribute('aria-selected')).toBe('true')
    tab('directory').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
    expect(tab('plan').getAttribute('aria-selected')).toBe('true')
    // A click selects too.
    tab('hosts').click()
    expect(panel('hosts').hidden).toBe(false)
  })

  it('rail toggle collapses the rail and re-syncs the board view size', () => {
    const { v, activate } = boardBench()
    v.update(state)
    activate.mockClear()
    const toggle = v.root.querySelector('[data-testid="wb-rail-toggle"]') as HTMLElement
    toggle.click()
    expect(v.root.classList.contains('is-rail-collapsed')).toBe(true)
    expect(activate).toHaveBeenCalledTimes(1) // stage widened → board re-sync
    toggle.click()
    expect(v.root.classList.contains('is-rail-collapsed')).toBe(false)
  })
})

describe('workbench panels', () => {
  it('renders the ledger tiles and the archive verdict bar (2026-10-23 redesign)', () => {
    const { v } = bench()
    v.update(state)
    const pane = v.root.querySelector('.wb-pane')!
    // Tiles carry the headline numbers plus their definitions as tooltips.
    const tiles = [...pane.querySelectorAll('.wb-led-tile')].map(n => ({
      label: text(n.querySelector('.wb-led-tile-k')),
      value: text(n.querySelector('.wb-led-tile-v')),
      hint: n.getAttribute('title') ?? '',
      tone: n.classList.contains('is-danger') ? 'danger' : n.classList.contains('is-warn') ? 'warn' : '',
    }))
    expect(tiles.map(c => `${c.label}=${c.value}`)).toEqual(['待回执=1', '陈旧=1', '死信=1', '已归档=12']) // the receiptless row is not owed
    for (const t of tiles) expect(t.hint.length).toBeGreaterThan(10)
    expect(tiles.map(t => t.tone)).toEqual(['', 'warn', 'danger', ''])
    // The archive split is one proportional bar with a labelled legend.
    const bar = pane.querySelector('.wb-led-split-bar')!
    expect(bar.querySelectorAll('.wb-led-seg').length).toBe(4)
    expect(bar.getAttribute('aria-label')).toBe('归档结局：完成 9，拒绝 1，失败 1，放弃 1')
    // The server's receipt vocabulary ('rejected', 'failed'), never a
    // made-up 'declined' — each with its own tone, none lumped into "other".
    expect([...bar.querySelectorAll('.wb-led-seg')].map(s => s.className)).toEqual(['wb-led-seg is-completed', 'wb-led-seg is-rejected', 'wb-led-seg is-failed', 'wb-led-seg is-abandoned'])
    // Forensics fold away by default.
    const forensics = pane.querySelector('details.wb-led-forensics') as HTMLDetailsElement
    expect(forensics.open).toBe(false)
    expect(text(forensics)).toContain('claims 368')
    // The tab badge counts what is owed and turns red on a dead letter.
    const badge = v.root.querySelector('.wb-tab[data-sec="ledger"] .wb-tab-badge')!
    // Owed = 1 receipt still expected + 1 dead letter; the receiptless row owes nothing.
    expect(text(badge)).toBe('2')
    expect(badge.classList.contains('is-danger')).toBe(true)
  })

  it('gh#20 W-C: the host rail renders one card per peer — lamp, label, link badge, version, and the drill-down opens the peer chat', async () => {
    const { v, remoteSessionLog } = bench()
    // A dedicated state: two peers with the W-A/W-C facts (the shared
    // fixture stays single-peer so the directory/count pins stay intact).
    v.update({
      ...state,
      peers: [
        { url: 'http://10.20.30.11:13080', score: 687700, link: 'linked', verified: true, name: '评审主机', version: '0.6.26', lastContactAt: NOW - 10_000 },
        { url: 'http://10.20.30.14:13080', score: 1200, link: 'stranger', verified: false, lastContactAt: NOW - 20 * 60_000 },
      ],
    })
    const rows = [...v.root.querySelectorAll<HTMLElement>('.wb-host-row')]
    expect(rows).toHaveLength(2)
    // Sorted: linked first. Row 1 carries the published name, the linked
    // badge with the verified tick, the version chip and a fresh lamp.
    expect(rows[0]!.textContent).toContain('评审主机')
    expect(rows[0]!.querySelector('.wb-host-badge.is-linked')).not.toBeNull()
    expect(rows[0]!.querySelector('.wb-host-badge')!.textContent).toContain('✓')
    expect(rows[0]!.querySelector('.wb-host-ver')!.textContent).toBe('0.6.26')
    expect(rows[0]!.querySelector('.wb-host-lamp')!.classList.contains('is-live')).toBe(true)
    // Row 2: stranger + failed verification + a stale lamp (20 min).
    expect(rows[1]!.querySelector('.wb-host-badge.is-stranger')).not.toBeNull()
    expect(rows[1]!.querySelector('.wb-host-badge')!.textContent).toContain('✗')
    expect(rows[1]!.querySelector('.wb-host-lamp')!.classList.contains('is-cold')).toBe(true)
    // Drill-down: clicking the row opens the peer chat and reads its remote log.
    rows[0]!.click()
    await vi.waitFor(() => expect(remoteSessionLog).toHaveBeenCalled())
    expect(v.root.querySelector('.wb-chat.is-open')).not.toBeNull()
  })

  it('gh#24: the lamp tells failure from success — red on a fresh failure, and all four states pinned', () => {
    const { v } = bench()
    // gh#24 core semantics: a FRESH FAILED contact is red (recency alone
    // used to glow green); plus the full regression matrix in one poll —
    // live (fresh success), fail (fresh failure), warm (~3m success),
    // cold (stale), unknown (never contacted).
    v.update({
      ...state,
      peers: [
        { url: 'http://10.0.0.1:13080', score: 100, lastContactAt: NOW - 5_000, lastContactOk: false },
        { url: 'http://10.0.0.2:13080', score: 100, lastContactAt: NOW - 10_000, lastContactOk: true },
        { url: 'http://10.0.0.3:13080', score: 100, lastContactAt: NOW - 3 * 60_000, lastContactOk: true },
        { url: 'http://10.0.0.4:13080', score: 100, lastContactAt: NOW - 20 * 60_000, lastContactOk: true },
        { url: 'http://10.0.0.5:13080', score: 100 },
      ],
    })
    const lampOf = (host: string): HTMLElement => [...v.root.querySelectorAll<HTMLElement>('.wb-host-row')]
      .find(row => row.textContent?.includes(host))!
      .querySelector('.wb-host-lamp')!
    expect(lampOf('10.0.0.1:13080').classList.contains('is-fail')).toBe(true)
    expect(lampOf('10.0.0.1:13080').classList.contains('is-live')).toBe(false)
    expect(lampOf('10.0.0.2:13080').classList.contains('is-live')).toBe(true)
    expect(lampOf('10.0.0.3:13080').classList.contains('is-warm')).toBe(true)
    expect(lampOf('10.0.0.4:13080').classList.contains('is-cold')).toBe(true)
    expect(lampOf('10.0.0.5:13080').classList.contains('is-unknown')).toBe(true)
    // The tooltip names the outcome, so red explains itself.
    expect(lampOf('10.0.0.1:13080').title).toContain('失败')
  })

  it('a login that turns hosts away is named: under the host that has it, and above the list for this host', () => {
    const { v } = bench()
    const said = (): string[] => [...v.root.querySelectorAll('.wb-host-why')].map(node => `${node.previousElementSibling?.querySelector('.wb-host-name')?.textContent ?? '-'}: ${node.textContent!}`)
    const peer = (name: string, more: object) => ({ url: `http://${name}:13080`, name, score: 100, lastContactAt: NOW - 5_000, lastContactOk: false, ...more })
    v.update({ ...state, peers: [peer('shut', { lastContactShut: { status: 401 } }), peer('gone', {}), peer('moved', { lastContactShut: { status: 308, moved: 'https://moved' } }), peer('broken', { lastContactShut: { status: 502 } }), peer('open', { lastContactOk: true })] })
    expect(said()).toEqual([expect.stringMatching(/^shut: 那边的 DSH 前面有登录（HTTP 401）.*peerPort/), 'moved: 这个地址转到 https://moved：把本机 peers 里的这一条改成它。'])
    // About this host, also with no other host in the list.
    const shut = { addressShut: { url: 'http://a.example', status: 401 } }
    v.update({ ...state, peers: [], host: shut })
    expect(said()).toEqual([expect.stringMatching(/http:\/\/a\.example .*HTTP 401。DSH 前面的登录.*peerPort/)])
    // One thing to do at a time: first the port, then the address that leads to it.
    v.update({ ...state, peers: [], host: { ...shut, peerPort: { port: 41243, open: false, why: 'EADDRINUSE' } } })
    expect(said()).toEqual([expect.stringMatching(/端口 41243 没有开成（EADDRINUSE）/)])
    v.update({ ...state, peers: [], host: { ...shut, peerPort: { port: 41243, open: true } } })
    expect(said()).toEqual([expect.stringMatching(/HTTP 401。.*端口是 41243，把 originClaimUrl 改成它的地址/)])
    v.update({ ...state, peers: [], host: { addressShut: { url: 'http://a.example:41243', status: 401 }, peerPort: { port: 41243, open: true } } })
    expect(said()).toEqual([expect.stringMatching(/HTTP 401。那个地址上的 41243 还被 DSH 前面的登录占着：给登录换一个端口。$/)])
    v.update({ ...state, peers: [], host: { addressShut: { url: 'http://a.example', status: 308, moved: 'https://a.example' }, peerPort: { port: 41243, open: true } } })
    expect(said()).toEqual([expect.stringMatching(/HTTP 308。它转到 https:\/\/a\.example：把 originClaimUrl 改成那个地址，别的宿主的 peers 里也用它。$/)])
    v.update({ ...state, peers: [], host: { peerPort: { port: 41243, open: true }, addressShut: { url: 'http://a.example', status: 502 } } })
    expect(said()).toEqual(['-: 别的宿主进不来：它们在 http://a.example 读本机名片，得到的是 HTTP 502。'])
    v.update({ ...state, peers: [], host: { peerPort: { port: 41243, open: true } } })
    expect(said()).toEqual([])
  })

  it('gh#24: the linked badge tooltip follows the verified mark', () => {
    const { v } = bench()
    v.update({
      ...state,
      peers: [
        { url: 'http://10.0.0.1:13080', score: 100, link: 'linked', verified: true },
        { url: 'http://10.0.0.2:13080', score: 100, link: 'linked', verified: false },
      ],
    })
    const badgeOf = (host: string): HTMLElement => [...v.root.querySelectorAll<HTMLElement>('.wb-host-row')]
      .find(row => row.textContent?.includes(host))!
      .querySelector('.wb-host-badge')!
    expect(badgeOf('10.0.0.1:13080').textContent).toContain('✓')
    expect(badgeOf('10.0.0.1:13080').title).toContain('验签有效')
    // linked ✗: the tooltip must not claim a valid signature.
    expect(badgeOf('10.0.0.2:13080').textContent).toContain('✗')
    expect(badgeOf('10.0.0.2:13080').title).not.toContain('验签有效')
    expect(badgeOf('10.0.0.2:13080').title).toContain('尚未持有验签通过的卡片')
  })

  it('renders ledger rows and settles a dead letter through the abandon seam', async () => {
    const { v, abandon } = bench()
    v.update(state)
    const pane = v.root.querySelector('.wb-pane')!
    // Results first: the brief heads each card; ids and teams sit in the meta line.
    const groups = [...pane.querySelectorAll('.wb-led-group')].map(g => ({
      head: text(g.querySelector('.wb-led-group-head')),
      tasks: [...g.querySelectorAll('.wb-led-task')].map(n => text(n)),
    }))
    // Grouped by what to do: dead letters (red) → stale (amber) → receiptless (muted).
    expect(groups.map(g => g.head.split(' · ')[0])).toEqual(['死信', '陈旧', '免回执'])
    expect(groups[0]!.tasks).toEqual(['direct-cccccccc'])
    expect(groups[1]!.tasks).toEqual(['direct-aaaaaaaa'])
    expect(groups[2]!.tasks).toEqual(['direct-bbbbbbbb'])
    const metas = [...pane.querySelectorAll('.wb-led-meta')].map(n => text(n)).join('|')
    // Past its hour the server stops calling the row settleable — no 可结算 chip.
    expect(metas).not.toContain('可结算')
    expect(metas).toContain('无回执债')
    // Color only where a hand is needed: dead red, stale amber, receiptless quiet.
    expect(pane.querySelector('.wb-led-card.is-danger .wb-led-task')!.textContent).toBe('direct-cccccccc')
    expect(pane.querySelector('.wb-led-card.is-warn .wb-led-task')!.textContent).toBe('direct-aaaaaaaa')
    expect(pane.querySelector('.wb-led-card.is-muted .wb-led-task')!.textContent).toBe('direct-bbbbbbbb')
    const btn = [...pane.querySelectorAll('button')].find(b => text(b) === '清账')!
    btn.click()
    await vi.waitFor(() => expect(text(btn)).toBe('已清'))
    expect(abandon).toHaveBeenCalledWith('direct-cccccccc', 'workbench dead-letter cleanup')
  })

  it('marks a home-host forwarding activity distinctly from inbound traffic', () => {
    const { v } = bench()
    v.update({ ...state, activity: [{ ts: NOW, dir: 'fwd', team: 'dsh/11111111', peer: 'https://home.example', ok: true }] })
    expect([...v.root.querySelectorAll('.wb-row-dir')].map(node => [text(node), node.getAttribute('aria-label')])).toContainEqual(['⇢', '转发'])
  })

  it('renders activity: in-flight first, failed inbound marked', () => {
    const { v } = bench()
    v.update(state)
    const panes = [...v.root.querySelectorAll('.wb-pane')]
    const activityPane = panes.find(p => text(p).includes('活动环'))!
    expect(activityPane.innerHTML.indexOf('dsh/11111111')).toBeGreaterThanOrEqual(0)
    expect(activityPane.querySelector('.wb-row-dir.is-fail')).not.toBeNull()
  })

  it('activity rows name the session behind a team; the id rides the tooltip, unknown teams stay ids', () => {
    const { v } = bench()
    v.update({ ...state, activity: [...(state.activity ?? []), { ts: NOW - 1_000, dir: 'in', team: 'dsh/abcdef00', peer: '10.20.30.11:13080', ok: true }] })
    const pane = [...v.root.querySelectorAll('.wb-pane')].find(p => text(p).includes('活动环'))!
    const cells = [...pane.querySelectorAll<HTMLElement>('.wb-row-team')]
    // in-flight + 3 ring rows
    expect(cells.map(c => text(c))).toEqual(['scout-01', 'scout-01', 'cold-02', 'dsh/abcdef00'])
    expect(cells[0]!.title).toBe('dsh/11111111')
  })

  it('an empty published name falls back to the id; a peer-published name carries a visible 远端 chip (review #72)', () => {
    const { v } = bench()
    v.update({ ...state,
      remote: [{ team: 'dsh-host-ca0c0a8d', name: 'scout-01', origin: 'node 10.20.30.11' }, { team: 'dsh-host-00000000', name: '' }],
      inFlight: [],
      activity: [
        { ts: NOW - 1_000, dir: 'in', team: 'dsh/11111111', peer: 'x', ok: true },
        { ts: NOW - 2_000, dir: 'in', team: 'dsh-host-ca0c0a8d', peer: 'x', ok: true },
        { ts: NOW - 3_000, dir: 'in', team: 'dsh-host-00000000', peer: 'x', ok: true },
      ] })
    const pane = [...v.root.querySelectorAll('.wb-pane')].find(p => text(p).includes('活动环'))!
    const cells = [...pane.querySelectorAll<HTMLElement>('.wb-row-team')]
    // The local scout-01 and the peer that also calls itself scout-01 no longer read alike.
    expect(cells.map(c => text(c))).toEqual(['scout-01', 'scout-01远端', 'dsh-host-00000000'])
    expect(cells[1]!.querySelector('.wb-row-remote')).not.toBeNull()
    expect(cells[0]!.querySelector('.wb-row-remote')).toBeNull()
  })

  it('cold sessions collapse into one action; an unknown version shows no badge', () => {
    const { v } = bench()
    const colds = ['c-1', 'c-2', 'c-3', 'c-4'].map((n, i) => ({ id: `session-c${i}`, label: `l${i}`, team: `dsh/c000000${i}`, name: n, live: false, joined: true }))
    v.update({ ...state, version: undefined, sessions: [...(state.sessions ?? []), ...colds] })
    const pane = [...v.root.querySelectorAll('.wb-pane')].find(p => text(p).includes('待办行动'))!
    const actions = [...pane.querySelectorAll('.wb-action-text')].map(n => text(n))
    expect(actions.filter(t => t.startsWith('冷会话'))).toEqual(['冷会话 5 个（cold-02、c-1、c-2 等 5 个）：在 GUI 打开即可唤醒加入面'])
    const badge = v.root.querySelector<HTMLElement>('.wb-badge')!
    expect(badge.hidden).toBe(true)
    expect(text(badge)).toBe('')
  })

  it('#990: a sleeping member asks for nothing; it is told apart from a cold one, and so is one that something keeps awake', () => {
    const { v } = bench()
    const seat = (id: string, name: string, extra: Record<string, unknown>) => ({ id, label: id, team: `dsh/${id.slice(8)}`, name, joined: true, ...extra })
    const canvas = { ...state.canvas!, teams: [{ name: 'nap', team: 'dsh/canvas/nap', members: [{ id: 'session-aaaaaaaa', live: false, joined: true }] }] }
    v.update({ ...state, canvas, sessions: [...(state.sessions ?? []),
      seat('session-aaaaaaaa', 'sleeper', { live: false, asleepSince: new Date(2026, 11, 22, 9, 5).getTime() }),
      seat('session-bbbbbbbb', 'kept', { live: true, awake: ['goal-active'] }),
      seat('session-cccccccc', 'busy', { live: true, awake: ['busy', 'below-threshold', 'open-tickets'] }),
    ] })
    expect([...v.root.querySelectorAll('.wb-action-text')].map(n => text(n)).filter(t => t.startsWith('冷会话'))).toEqual(['冷会话 1 个（cold-02）：在 GUI 打开即可唤醒加入面'])
    expect([...v.root.querySelectorAll('.wb-dir-head')].map(n => text(n)).join('|')).toContain('3 在线 · 1 睡着 · 1 冷')
    const items = [...v.root.querySelectorAll<HTMLElement>('.wb-directory .wb-item')]
    const item = (name: string): HTMLElement => items.find(n => text(n.querySelector('.wb-item-label')!) === name)!
    const sub = (name: string): string => text(item(name).querySelector('.wb-item-sub')!)
    expect(sub('sleeper')).toBe('睡着（12月22日 09:05 起），有活或有人找就醒 · dsh/aaaaaaaa')
    expect(sub('kept')).toBe('上次查看没睡：目标进行中 · dsh/bbbbbbbb')
    // A member at work is nothing to look at; hovered, it still says why.
    expect(sub('busy')).toBe('dsh/cccccccc')
    expect(item('busy').title).toContain('上次查看没睡：正在干活、空闲还不够久、手上有工单')
    item('sleeper').click()
    expect(v.root.querySelector<HTMLElement>('.wb-chat-dot')!.title).toContain('睡着')
    items.find(n => text(n).includes('nap'))!.click()
    expect([...v.root.querySelectorAll<HTMLElement>('.wb-member-dot')].map(n => [text(n), n.title])).toEqual([['○ 睡着', '睡着（12月22日 09:05 起），有活或有人找就醒']])
  })

  it('derives plan actions: dead cleanup, stale nudge with copy brief, cold wake', () => {
    const { v, copy } = bench()
    v.update(state)
    const panes = [...v.root.querySelectorAll('.wb-pane')]
    const pane = panes.find(p => text(p).includes('待办行动'))!
    const actions = [...pane.querySelectorAll('.wb-action-text')].map(n => text(n))
    expect(actions).toContain('1 件活过了一天没等到回执：看看要不要重派（一周后自己归档）')
    expect(actions.some(t => t.includes('催办 direct-aaaaaaaa'))).toBe(true)
    expect(actions.some(t => t.includes('冷会话 1 个（cold-02）'))).toBe(true)
    // The nudge names its target.
    expect(actions.some(t => t.includes('→ scout-01（等待'))).toBe(true)
    const nudge = [...pane.querySelectorAll('button')].find(b => text(b) === '复制催办')!
    nudge.click()
    expect(copy).toHaveBeenCalledTimes(1)
    expect(copy.mock.calls[0]![0]).toContain('task direct-aaaaaaaa')
    // Dispatch drafting present with target options.
    const select = pane.querySelector('.wb-select') as HTMLSelectElement
    const options = [...select.options].map(o => o.value)
    expect(options).toContain('dsh/11111111')
    expect(options).toContain('dsh/canvas/ygl')
    expect(options).toContain('dsh-host-ca0c0a8d')
  })

  it('keeps dispatch input across polls and drafts a pasteable brief', () => {
    const { v, copy } = bench()
    v.update(state)
    const panes = [...v.root.querySelectorAll('.wb-pane')]
    const pane = panes.find(p => p.querySelector('.wb-textarea') !== null)!
    const select = pane.querySelector('.wb-select') as HTMLSelectElement
    const area = pane.querySelector('.wb-textarea') as HTMLTextAreaElement
    select.value = 'dsh/11111111'
    area.value = '做点工作并回报'
    document.body.append(v.root)
    v.selectTab('plan')
    area.focus()
    v.update({ ...state, tasksDead: [] }) // a poll must not wipe user input, nor take the field away under it, also when the list above it changes
    const areaAfter = pane.querySelector('.wb-textarea') as HTMLTextAreaElement
    expect(areaAfter.value).toBe('做点工作并回报')
    expect(document.activeElement).toBe(area)
    expect(text(pane)).not.toContain('没等到回执')
    v.root.remove()
    const btn = [...pane.querySelectorAll('button')].find(b => text(b) === '复制任务书')!
    btn.click()
    expect(copy.mock.calls[0]![0]).toBe('a2a_route 派单 → dsh/11111111：\n做点工作并回报')
  })

  it('healthy state renders the calm banner', () => {
    const { v } = bench()
    v.update({
      version: '0.6.2',
      sessions: [{ id: 'session-11111111-aaaa', label: 'l', team: 'dsh/11111111', live: true }],
      tasks: [],
      tasksDead: [],
    })
    const panes = [...v.root.querySelectorAll('.wb-pane')]
    const planPane = panes.find(p => text(p).includes('网络健康'))!
    expect(text(planPane.querySelector('.wb-pane-head'))).toContain('网络健康')
  })

  it('chat drawer shows a picked session as text only and closes via ✕ (0.6.13)', () => {
    const { v } = bench()
    v.update({ ...state, sessions: [{ ...state.sessions![0]!, name: '<img src=x onerror=1>' }] })
    const item = [...v.root.querySelectorAll('.wb-item-label')].find(n => text(n) === '<img src=x onerror=1>')!
    item.click()
    const chat = v.root.querySelector('.wb-chat')!
    expect(chat.classList.contains('is-open')).toBe(true)
    expect(text(chat.querySelector('.wb-chat-title'))).toBe('<img src=x onerror=1>')
    expect(chat.querySelectorAll('img').length).toBe(0)
    const close = [...chat.querySelectorAll('button')].find(b => text(b) === '✕')!
    close.click()
    expect(v.root.querySelector('.wb-chat')!.classList.contains('is-open')).toBe(false)
  })

  it('each header pill is a button that opens the ledger group behind its count', () => {
    const { v } = bench()
    v.update(state)
    const pill = (t: string) => [...v.root.querySelectorAll<HTMLButtonElement>('.wb-header-stats .wb-alert')].find(p => text(p) === t)!
    expect(pill('死信 1').tagName).toBe('BUTTON')
    // Data mode (no board): the panes sit on the stage — the pill scrolls to
    // the group behind its count.
    const scrolled: string[] = []
    // jsdom has no scrollIntoView: stand one in for the test only.
    const proto = HTMLElement.prototype as unknown as { scrollIntoView?: unknown }
    proto.scrollIntoView = function (this: HTMLElement) { scrolled.push(this.dataset.group ?? this.className) }
    try {
      pill('陈旧 1').click()
      pill('死信 1').click()
    } finally {
      delete proto.scrollIntoView
    }
    expect(scrolled).toEqual(['陈旧', '死信'])
    const groups = [...v.root.querySelectorAll<HTMLElement>('.wb-led-group')].map(g => g.dataset.group)
    expect(groups).toContain('死信')
    expect(groups).toContain('陈旧')
  })

  it('the header pills stay over a poll that brings the same counts, and follow one that brings others', () => {
    const { v } = bench()
    const pills = () => [...v.root.querySelectorAll<HTMLElement>('.wb-header-stats .wb-alert')]
    v.update(state)
    const before = pills()
    expect(before.map(p => text(p))).toEqual(['死信 1', '陈旧 1'])
    v.update({ ...state })
    expect(pills()).toEqual(before)
    expect(pills()[0]).toBe(before[0])
    v.update({ ...state, tasksDead: [] })
    expect(pills().map(p => text(p))).toEqual(['陈旧 1'])
    v.update({ ...state, tasks: [], tasksDead: [] })
    expect(text(v.root.querySelector('.wb-header-stats'))).toBe('● 无异常')
    // Without a state nothing is said, and the same counts are said again after it.
    v.update(state); v.update(null)
    expect(text(v.root.querySelector('.wb-header-stats'))).toBe('')
    v.update(state)
    expect(pills().map(p => text(p))).toEqual(['死信 1', '陈旧 1'])
  })

  it('header carries the verdict: exceptions only, forensics on the ledger', () => {
    const { v } = bench()
    v.update(state)
    const stats = v.root.querySelector('.wb-header-stats')!
    const pills = [...stats.querySelectorAll('.wb-alert')].map(p => text(p))
    // fixture: 1 dead letter, 1 stale row, 0 conflicts
    expect(pills).toEqual(['死信 1', '陈旧 1'])
    expect(stats.querySelector('.wb-alert-danger')).not.toBeNull()
    expect(text(stats)).not.toContain('claims')
    const forensics = text(v.root.querySelector('.wb-forensics'))
    expect(forensics).toContain('claims 368')
    expect(forensics).toContain('conflicts 0')
    expect(text(v.root.querySelector('.wb-badge'))).toBe('v0.6.2')
  })

  it('a healthy host shows a quiet header', () => {
    const { v } = bench()
    // Healthy = no stale rows (the header derives 陈旧 from the rows, as the 台账 tab does), no dead letters.
    v.update({ ...state, tasks: [], tasksDead: [], tasksStaleCount: 0, idempotency: { claimsFresh: 1, replays: 0, conflicts: 0 } })
    const stats = v.root.querySelector('.wb-header-stats')!
    expect(stats.querySelectorAll('.wb-alert').length).toBe(0)
    expect(text(stats)).toContain('无异常')
  })

  it('a fire-forget expiry never lights the header red, and fresh receiptless rows are not stale', () => {
    const { v } = bench()
    v.update({
      ...state,
      tasks: [{ taskId: 'direct-ffff0001', team: 'dsh/22222222', startedAt: NOW - 60_000, status: 'pending', receiptExpected: false }],
      tasksStaleCount: 1, // the server count would call this fresh receiptless row stale
      tasksDead: [{ taskId: 'direct-ffff0002', team: 'dsh/22222222', startedAt: NOW - 90_000_000, deadAt: NOW - 1_000, reason: 'fire-forget' }],
    })
    expect(v.root.querySelectorAll('.wb-header-stats .wb-alert').length).toBe(0)
    expect(text(v.root.querySelector('.wb-header-stats'))).toContain('无异常')
  })

  it('an inbound receipt we owe past its hour reads 欠回执, never 陈旧, and is not nudged; fire-forget is not cleanup', () => {
    const { v } = bench()
    v.update({
      ...state,
      tasks: [{ taskId: 'direct-in000009', team: 'dsh/11111111', peer: 'local:cargo/22222222', startedAt: NOW - 2 * 3_600_000, status: 'pending', direction: 'inbound', receiptExpected: true, settleable: false }],
      tasksDead: [{ taskId: 'direct-ffff0003', team: 'dsh/22222222', startedAt: NOW - 90_000_000, deadAt: NOW - 1_000, reason: 'fire-forget' }],
    })
    expect([...v.root.querySelectorAll('.wb-header-stats .wb-alert')].map(p => text(p))).toEqual(['欠回执 1'])
    const pane = [...v.root.querySelectorAll('.wb-pane')].find(p => text(p).includes('待办行动'))!
    const actions = [...pane.querySelectorAll('.wb-action-text')].map(n => text(n))
    expect(actions.some(t => t.includes('催办'))).toBe(false)
    expect(actions.some(t => t.includes('没等到回执'))).toBe(false)
  })

  it('a card of the ledger opens the conversation as it is now, not as it was when the card was made', () => {
    const { v } = bench(), row = { id: 's-now', label: 'dsh-1', name: '小甲', team: 'dsh/11111111' }
    const s = (live: boolean): StateBody => ({ sessions: [{ ...row, live }], tasksDead: [{ taskId: 'direct-now', team: row.team, startedAt: NOW - 90_000_000, deadAt: NOW - 3_600_000, reason: 'unconsumed', brief: '核价' }] })
    v.update(s(true)); const card = v.root.querySelector<HTMLElement>('.wb-led-card.is-link')!
    v.update(s(false)); expect(card.isConnected).toBe(true); card.click()
    expect(v.root.querySelector('.wb-chat-dot')!.classList.contains('is-cold')).toBe(true)
  })

  it('a count since the first start raises no alarm: conflicts of idempotency keys are read on the ledger, under 取证', () => {
    const { v } = bench()
    v.update({ ...state, tasks: [], tasksDead: [], idempotency: { claimsFresh: 1, replays: 0, conflicts: 2 } })
    expect(text(v.root.querySelector('.wb-header-stats'))).toBe('● 无异常')
    expect([...v.root.querySelectorAll('.wb-action-text')].map(n => text(n)).filter(t => t.includes('幂等'))).toEqual([])
    expect(text(v.root.querySelector('.wb-forensics'))).toContain('conflicts 2')
  })
})

describe('directory search & filters (0.6.6)', () => {
  function visibleLabels(v: ReturnType<typeof createWorkbench>): string[] {
    return [...v.root.querySelectorAll('.wb-directory .wb-item .wb-item-label')].map(n => text(n))
  }

  it('unified search narrows rows across sections and reports no matches', () => {
    const { v } = bench()
    v.update(state)
    const search = v.root.querySelector('.wb-search') as HTMLInputElement
    search.value = 'cold'
    search.dispatchEvent(new Event('input'))
    let labels = visibleLabels(v)
    expect(labels.some(l => l.includes('cold-02'))).toBe(true)
    expect(labels.some(l => l.includes('scout-01'))).toBe(false)
    // Searching by remote name hits the remote section.
    search.value = 'remote-host'
    search.dispatchEvent(new Event('input'))
    labels = visibleLabels(v)
    expect(labels.length).toBe(1)
    expect(labels[0]!).toContain('remote-host')
    // Nothing matches → explicit empty state, sections hidden.
    search.value = 'zzz-no-such-thing'
    search.dispatchEvent(new Event('input'))
    expect(visibleLabels(v).length).toBe(0)
    expect(text(v.root.querySelector('.wb-directory'))).toContain('无匹配条目')
  })

  it('search survives a poll and matches canvas teams and remote handles', () => {
    const { v } = bench()
    v.update(state)
    const search = v.root.querySelector('.wb-search') as HTMLInputElement
    search.value = 'nel157/a1b2c3d4'
    search.dispatchEvent(new Event('input'))
    v.update(state) // a poll must not wipe the input
    expect((v.root.querySelector('.wb-search') as HTMLInputElement).value).toBe('nel157/a1b2c3d4')
    const labels = visibleLabels(v)
    expect(labels.length).toBe(1)
    expect(labels[0]!).toContain('ygl')
  })

  it('category chips narrow the directory to one group', () => {
    const { v } = bench()
    v.update(state)
    const chip = (label: string): HTMLElement => {
      const found = [...v.root.querySelectorAll('.wb-filter')].find(n => text(n) === label)
      expect(found).toBeDefined()
      return found as HTMLElement
    }
    chip('本机').click()
    let labels = visibleLabels(v)
    expect(labels.some(l => l.includes('scout-01'))).toBe(true)
    expect(labels.some(l => l.includes('cold-02'))).toBe(true)
    expect(labels.some(l => l.includes('remote-host'))).toBe(false)
    expect(labels.some(l => l.includes('ygl'))).toBe(false)
    expect(chip('本机').classList.contains('is-active')).toBe(true)
    chip('远端').click()
    labels = visibleLabels(v)
    expect(labels.length).toBe(2) // gh#37 fixture: the bare host row + the handle row
    expect(labels.some(l => l.includes('remote-host'))).toBe(true)
    expect(labels.some(l => l.includes('测试席-远端'))).toBe(true)
    chip('全部').click()
    expect(visibleLabels(v).length).toBe(5) // 2 sessions + 1 canvas + 2 remote (peers moved to 主机)
    expect([...v.root.querySelectorAll('.wb-filter')].map(n => text(n))).toEqual(['全部', '本机', '队', '远端', '日志'])
  })

  it('canvas-team badges annotate session and remote rows', () => {
    const { v } = bench()
    v.update(state)
    const items = [...v.root.querySelectorAll('.wb-directory .wb-item')]
    const scout = items.find(n => text(n).includes('scout-01'))!
    expect(text(scout.querySelector('.wb-item-badge'))).toBe('▤ ygl')
    expect(scout.querySelector('.wb-item-badge')!.getAttribute('title')).toContain('dsh/canvas/ygl')
    const remote = items.find(n => text(n).includes('remote-host'))!
    expect(text(remote.querySelector('.wb-item-badge'))).toBe('▤ ygl')
    // The cold session has no canvas membership → no badge node at all.
    const cold = items.find(n => text(n).includes('cold-02'))!
    expect(cold.querySelector('.wb-item-badge')).toBeNull()
  })
})

describe('inline-only reach (0.6.10)', () => {
  it('no jump affordance exists anywhere: rows select in place, nothing navigates', () => {
    const { v } = bench()
    v.update(state)
    // 0.6.7/0.6.8's ↗ (openLocal broadcast / openRemote deep link) is gone
    // by ruling — 禁止任何跳转，全部使用响应式布局.
    expect(v.root.querySelector('.wb-item-open')).toBeNull()
    // Local rows open the chat drawer (0.6.13); remote rows do too (0.6.15,
    // transcript through the proxy) — reading in place, nothing navigates.
    const items = [...v.root.querySelectorAll('.wb-directory .wb-item')]
    const scout = items.find(n => text(n).includes('scout-01'))!
    ;(scout.querySelector('.wb-item-label') as HTMLElement).click()
    expect(v.root.querySelector('.wb-chat.is-open')).not.toBeNull()
    const remote = items.find(n => text(n).includes('remote-host'))!
    ;(remote.querySelector('.wb-item-label') as HTMLElement).click()
    expect(v.root.querySelector('.wb-chat.is-open')).not.toBeNull()
    expect(text(v.root.querySelector('.wb-chat'))).toContain('remote-host')
  })

  it('a local session row dispatches through the chat drawer\u2019s inline 快派 form', async () => {
    const { v, dispatchQuick } = bench()
    v.update(state)
    const item = [...v.root.querySelectorAll('.wb-item-label')].find(n => text(n).includes('scout-01'))!
    item.click()
    const form = v.root.querySelector('.wb-chat .wb-dispatch-form') as HTMLFormElement
    expect(form).not.toBeNull()
    ;(form.querySelector('.wb-dispatch-text') as HTMLTextAreaElement).value = 'local hello'
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(dispatchQuick).toHaveBeenCalledWith('dsh/11111111', 'local hello'))
  })
})

describe('canvas inspector member management (0.6.6)', () => {
  it('#335 retained suspended rows are not counted and require owner CAS actions', async () => {
    const regulateSuspended = vi.fn(async () => ({ ok: false, error: 'changed; refresh' }))
    const { v, canvasOp } = bench({ regulateSuspended })
    const records = [{ team: 'ygl', member: 'dsh/aaaaaaaa', reason: 'leave', token: 'one' }]
    v.update({ ...state, canvas: { revision: 7, teams: [{ name: 'ygl', team: 'dsh/canvas/ygl', members: [] }], retainedMembers: [{ team: 'ygl', member: 'dsh/aaaaaaaa', suspended: true, records }] } })
    const card = openTeam(v)
    expect(text(card)).toContain('成员 · 0')
    expect(text(card)).toContain('已暂停 · 不参与路由')
    expect(text(card)).not.toContain('● 现场')
    const restore = [...card.querySelectorAll<HTMLButtonElement>('button')].find(b => text(b) === '显式恢复')!
    restore.click()
    await vi.waitFor(() => expect(regulateSuspended).toHaveBeenCalledWith('restore-suspended', 'ygl', 'dsh/aaaaaaaa', 7, records))
    await vi.waitFor(() => expect(text(restore.closest('.wb-member-row')!.nextElementSibling)).toBe('没有成功：changed; refresh'))
    expect(canvasOp).not.toHaveBeenCalled()
    const remove = [...card.querySelectorAll<HTMLButtonElement>('button')].find(b => text(b) === '删除暂停位')!
    remove.click()
    await vi.waitFor(() => expect(regulateSuspended).toHaveBeenCalledWith('delete-suspended', 'ygl', 'dsh/aaaaaaaa', 7, records))
  })
  function openTeam(v: ReturnType<typeof createWorkbench>): HTMLElement {
    const item = [...v.root.querySelectorAll('.wb-item-label')].find(n => text(n).includes('ygl'))!
    item.click()
    return v.root.querySelector('.wb-inspector .wb-card') as HTMLElement
  }

  it('lists members with local/remote dots and removes through canvasOp', () => {
    const { v, canvasOp } = bench()
    v.update(state)
    const card = openTeam(v)
    const rows = [...card.querySelectorAll('.wb-member-row')]
    expect(rows.length).toBe(2)
    expect(text(rows[0]!.querySelector('.wb-member-dot'))).toContain('● 现场')
    expect(text(rows[1]!.querySelector('.wb-member-dot'))).toContain('◇ 远端')
    // Local member shows the session label, remote shows the raw handle.
    expect(text(rows[0]!.querySelector('.wb-member-label'))).toContain('scout-01')
    expect(text(rows[1]!.querySelector('.wb-member-label'))).toBe('nel157/a1b2c3d4')
    ;([...rows[0]!.querySelectorAll('button')].find(b => text(b) === '移除') as HTMLElement).click()
    expect(canvasOp).toHaveBeenCalledWith('remove-member', 'ygl', 'session-11111111-aaaa')
  })

  it('marks CLI refs without a pinned home in the member panel and shows a known home', () => {
    const { v } = bench()
    v.update({ ...state, canvas: { teams: [{ name: 'ygl', team: 'dsh/canvas/ygl', members: [
      { id: 'ops-cli/a1b2c3d4e5f60718', remote: true, cliHome: null },
      { id: 'ops-cli/1111222233334444', remote: true, cliHome: 'https://home.example' },
    ] }] } })
    const card = openTeam(v)
    const rows = [...card.querySelectorAll('.wb-member-row')]
    expect(text(rows[0]?.querySelector('.wb-member-dot'))).toContain('home 未确定')
    expect(rows[0]?.querySelector('.wb-member-label')?.getAttribute('title')).toBe('home 未确定')
    expect(text(rows[1]?.querySelector('.wb-member-dot'))).not.toContain('home 未确定')
    expect(rows[1]?.querySelector('.wb-member-label')?.getAttribute('title')).toBe('https://home.example')
  })

  it('locally held CLI members explain ownership and never offer home selection', () => {
    const read = vi.fn()
    const { v, canvasOp } = bench({ cliHomeOptions: read })
    v.update({ ...state, canvas: { teams: [{ name: 'ygl', team: 'dsh/canvas/ygl', members: [{ id: 'ops-cli/a1b2c3d4e5f60718', remote: true, cliHome: null, cliHeld: true }] }] } })
    openTeam(v)
    expect(text(v.root.querySelector('.wb-inspector'))).toContain('本机持有，无需指定')
    expect(v.root.querySelector('.wb-cli-home')).toBeNull()
    expect(read).not.toHaveBeenCalled(); expect(canvasOp).not.toHaveBeenCalled()
  })

  it('shows a durable notice when local publish removed an old foreign home pin', () => {
    const { v } = bench()
    v.update({ ...state, canvas: { teams: [{ name: 'ygl', team: 'dsh/canvas/ygl', members: [{ id: 'ops-cli/a1b2c3d4e5f60718', remote: true, cliHome: null, cliHeld: true, cliHomeCleared: true }] }] } })
    openTeam(v)
    expect(text(v.root.querySelector('.wb-inspector'))).toContain('本机落户已清除旧 home 钉')
    expect(text(v.root.querySelector('.wb-inspector'))).toContain('离线后也不会恢复旧钉')
  })

  it('a fresh held response removes a stale home picker without presenting candidates', async () => {
    const read = vi.fn(async () => ({ ok: true, held: true, homes: [] }))
    const { v, canvasOp } = bench({ cliHomeOptions: read })
    v.update({ ...state, canvas: { teams: [{ name: 'ygl', team: 'dsh/canvas/ygl', members: [{ id: 'ops-cli/a1b2c3d4e5f60718', remote: true, cliHome: null }] }] } })
    openTeam(v)
    const form = v.root.querySelector('.wb-cli-home') as HTMLFormElement
    ;(form.querySelector('button[type=button]') as HTMLButtonElement).click()
    await vi.waitFor(() => expect(text(form)).toContain('本机持有，无需指定'))
    expect((form.querySelector('select') as HTMLSelectElement).hidden).toBe(true)
    expect((form.querySelector('button[type=button]') as HTMLButtonElement).hidden).toBe(true)
    expect((form.querySelector('button[type=submit]') as HTMLButtonElement).hidden).toBe(true)
    expect(canvasOp).not.toHaveBeenCalled()
  })

  it('unknown CLI home offers fresh candidates, requires explicit choice, and survives polling', async () => {
    const read = vi.fn(async () => ({ ok: true, homes: ['https://one.example', 'https://two.example'], unreadable: 2 }))
    const { v, canvasOp } = bench({ cliHomeOptions: read })
    const current: StateBody = { ...state, canvas: { teams: [{ name: 'ygl', team: 'dsh/canvas/ygl', members: [{ id: 'ops-cli/a1b2c3d4e5f60718', remote: true, cliHome: null }] }] } }
    document.body.appendChild(v.root)
    v.update(current); openTeam(v)
    const form = v.root.querySelector('.wb-cli-home') as HTMLFormElement
    const load = form.querySelector('button[type=button]') as HTMLButtonElement
    load.focus(); load.click()
    await vi.waitFor(() => expect(read).toHaveBeenCalledWith('ygl', 'ops-cli/a1b2c3d4e5f60718'))
    await vi.waitFor(() => expect(text(form)).toContain('有 2 台对端名片读不到'))
    const select = form.querySelector('select') as HTMLSelectElement
    // The keyboard goes on to the choice, unless it went somewhere else meanwhile.
    expect(document.activeElement).toBe(select)
    const elsewhere = v.root.querySelector<HTMLElement>('.wb-search')!
    load.click(); elsewhere.focus()
    await vi.waitFor(() => expect(load.hasAttribute('aria-busy')).toBe(false))
    expect(read).toHaveBeenCalledTimes(2); expect(document.activeElement).toBe(elsewhere)
    const submit = form.querySelector('button[type=submit]') as HTMLButtonElement
    expect(select.value).toBe(''); expect(submit.disabled).toBe(true); expect(canvasOp).not.toHaveBeenCalled()
    select.value = 'https://two.example'; select.dispatchEvent(new Event('change'))
    v.update(current)
    expect(v.root.querySelector('.wb-cli-home select')).toBe(select)
    expect(select.value).toBe('https://two.example')
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(canvasOp).toHaveBeenCalledWith('add-member', 'ygl', 'ops-cli/a1b2c3d4e5f60718', 'https://two.example'))
    await vi.waitFor(() => expect(text(form)).toContain('home 已指定'))
  })

  it('home candidate failures and empty lists stay visible without changing membership', async () => {
    const read = vi.fn().mockResolvedValueOnce({ ok: false, error: 'offline' }).mockResolvedValueOnce({ ok: true, homes: [], unreadable: 3 })
    const { v, canvasOp } = bench({ cliHomeOptions: read })
    v.update({ ...state, canvas: { teams: [{ name: 'ygl', team: 'dsh/canvas/ygl', members: [{ id: 'ops-cli/a1b2c3d4e5f60718', remote: true, cliHome: null }] }] } })
    openTeam(v)
    const form = v.root.querySelector('.wb-cli-home') as HTMLFormElement
    const load = form.querySelector('button[type=button]') as HTMLButtonElement
    const role = () => form.querySelector('.wb-hint')!.getAttribute('role')
    load.click(); await vi.waitFor(() => expect(text(form)).toContain('读取失败')); expect(role()).toBe('alert')
    load.click(); await vi.waitFor(() => expect(text(form)).toContain('没有已链接')); expect(role()).toBe('status')
    expect((form.querySelector('button[type=submit]') as HTMLButtonElement).disabled).toBe(true)
    expect(canvasOp).not.toHaveBeenCalled()
  })

  it('a failed explicit home save keeps the choice and shows a retryable validation error', async () => {
    const save = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const { v } = bench({ cliHomeOptions: async () => ({ ok: true, homes: ['https://home.example'], unreadable: 1 }), canvasOp: save })
    v.update({ ...state, canvas: { teams: [{ name: 'ygl', team: 'dsh/canvas/ygl', members: [{ id: 'ops-cli/a1b2c3d4e5f60718', remote: true, cliHome: null }] }] } })
    openTeam(v)
    const form = v.root.querySelector('.wb-cli-home') as HTMLFormElement
    ;(form.querySelector('button[type=button]') as HTMLButtonElement).click()
    await vi.waitFor(() => expect(text(form)).toContain('仍需你显式确认'))
    const select = form.querySelector('select') as HTMLSelectElement
    select.value = 'https://home.example'; select.dispatchEvent(new Event('change'))
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(text(form)).toContain('指定失败'))
    expect(form.querySelector('.wb-hint')!.getAttribute('role')).toBe('alert')
    expect(select.value).toBe('https://home.example')
    expect((form.querySelector('button[type=submit]') as HTMLButtonElement).disabled).toBe(false)
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(text(form)).toContain('home 已指定'))
    expect(save).toHaveBeenCalledTimes(2)
  })

  it('#334 keeps explicit source choice across unchanged polls, sends slot CAS and never conflates restore',async()=>{
    const confirmMember=vi.fn(async()=>({ok:false,error:'version changed'})),regulateSuspended=vi.fn(async()=>({ok:true}))
    const {v}=bench({confirmMember,regulateSuspended})
    const observed:StateBody={...state,canvas:{...state.canvas,revision:7,memberSlots:[{name:'ygl',member:'dsh/11111111',ownerKey:null,provenance:'unknown',suspended:true,compatibilityInference:false}]}}
    v.update(observed);let card=openTeam(v);const form=card.querySelector('.wb-member-provenance') as HTMLFormElement;expect(card.textContent).toContain('来源未确认');expect(card.textContent).toContain('已暂停')
    const select=form.querySelector('select')!;select.value='0';v.update(observed)
    card=v.root.querySelector('.wb-inspector')!;expect(v.root.contains(form)).toBe(true);expect(select.value).toBe('0')
    form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));await vi.waitFor(()=>expect(confirmMember).toHaveBeenCalledWith('ygl','dsh/11111111','session-11111111-aaaa',7,null,undefined))
    expect(regulateSuspended).not.toHaveBeenCalled();expect(form.textContent).toContain('version changed');v.root.remove()
  })
  it('adds members by picker (local session) and by manual remote handle', async () => {
    const { v, canvasOp } = bench()
    v.update(state)
    const card = openTeam(v)
    const form = card.querySelector('.wb-member-add') as HTMLFormElement
    const pick = form.querySelector('.wb-member-pick') as HTMLSelectElement
    const manual = form.querySelector('.wb-member-manual') as HTMLInputElement
    // Existing members are not pickable; the cold session is.
    const values = [...pick.options].map(o => o.value)
    expect(values).not.toContain('session-11111111-aaaa')
    expect(values).toContain('session-22222222-bbbb')
    // gh#37: handle rows are offered; bare host rows are not (they fail
    // the backend shape gate — the old picker offered dead options).
    expect([...pick.options].some(option=>option.dataset.member==='nel85/9abc1234')).toBe(true)
    expect(values).not.toContain('dsh-host-ca0c0a8d')
    pick.value = 'session-22222222-bbbb'
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(canvasOp).toHaveBeenCalledWith('add-member', 'ygl', 'session-22222222-bbbb', undefined, undefined))
    // A second deliberate submission starts only after the first request has settled.
    await vi.waitFor(() => expect(form.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled).toBe(false))
    // Manual handle wins over the picker when filled.
    manual.value = 'nel85/9abc1234'
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(canvasOp).toHaveBeenCalledWith('add-member', 'ygl', 'nel85/9abc1234', undefined, undefined))
    await vi.waitFor(() => expect(manual.value).toBe('')) // cleared only after confirmed success
  })

  it('add-member inputs survive polls (draftForm trick)', () => {
    const { v } = bench()
    v.update(state)
    const card = openTeam(v)
    const manual = card.querySelector('.wb-member-manual') as HTMLInputElement
    manual.value = 'nel85/9abc1234'
    v.update(state) // a poll must not rebuild the form
    const manualAfter = v.root.querySelector('.wb-member-manual') as HTMLInputElement
    expect(manualAfter.value).toBe('nel85/9abc1234')
    expect(manualAfter).toBe(manual) // same node re-mounted, not rebuilt
  })
})

describe('quick dispatch form (0.6.9)', () => {
  function openTeam(v: ReturnType<typeof createWorkbench>): HTMLElement {
    const item = [...v.root.querySelectorAll('.wb-item-label')].find(n => text(n).includes('ygl'))!
    item.click()
    return v.root.querySelector('.wb-inspector .wb-card') as HTMLElement
  }

  function openRemote(v: ReturnType<typeof createWorkbench>): HTMLElement {
    const item = [...v.root.querySelectorAll('.wb-item-label')].find(n => text(n).includes('remote-host'))!
    item.click()
    // 0.6.15: remote rows open the chat drawer — the dispatch form rides it.
    return v.root.querySelector('.wb-chat') as HTMLElement
  }

  it('dispatches from the remote row chat drawer keyed to the remote team handle', async () => {
    const { v, dispatchQuick } = bench()
    v.update(state)
    const card = openRemote(v)
    const form = card.querySelector('.wb-dispatch-form') as HTMLFormElement
    const area = form.querySelector('.wb-dispatch-text') as HTMLTextAreaElement
    area.value = 'across the mesh'
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(dispatchQuick).toHaveBeenCalledWith('dsh-host-ca0c0a8d', 'across the mesh'))
  })

  it('dispatches from the canvas team inspector keyed to the routing team; the note names the task', async () => {
    const { v, dispatchQuick } = bench()
    v.update(state)
    const card = openTeam(v)
    const form = card.querySelector('.wb-dispatch-form') as HTMLFormElement
    const area = form.querySelector('.wb-dispatch-text') as HTMLTextAreaElement
    area.value = 'quick line for ops'
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(dispatchQuick).toHaveBeenCalledWith('dsh/canvas/ygl', 'quick line for ops'))
    await vi.waitFor(() => expect(text(v.root.querySelector('.wb-dispatch-note'))).toContain('direct-qqqq1111'))
    // The draft survives a poll (draftForm trick, same as member inputs).
    area.value = 'second draft'
    v.update(state)
    const areaAfter = v.root.querySelector('.wb-dispatch-text') as HTMLTextAreaElement
    expect(areaAfter.value).toBe('second draft')
    expect(areaAfter).toBe(area)
  })

  it('what was sent to a canvas and what came back is under its form, the newest first, and comes while the caret is there', () => {
    const { v } = bench()
    const at = (ago: number) => new Date(NOW - ago).toISOString()
    const older = { taskId: 'direct-old', address: 'dsh/canvas/ygl', brief: '昨天的', at: at(9_000), ended: true, last: { at: at(8_000), from: 'dsh/11111111', disposition: 'result', outcome: 'completed', summary: '昨天做完了', settled: true } }
    const asked = { taskId: 'direct-new', address: 'dsh/canvas/ygl', brief: '看一下清单', at: at(5_000), ended: false }
    v.update({ ...state, sent: [asked, { ...older, address: 'dsh/canvas/other', brief: '别队的' }, older] })
    const card = openTeam(v), area = card.querySelector('.wb-dispatch-text') as HTMLTextAreaElement
    const said = () => [...v.root.querySelectorAll('.wb-dispatch .wb-msg-text')].map(text)
    expect(said()).toEqual(['看一下清单', '昨天的', '昨天做完了'])
    area.focus()
    v.update({ ...state, sent: [{ ...asked, ended: true, last: { ...older.last, summary: '清单没问题' } }, older] })
    expect(said()).toEqual(['看一下清单', '清单没问题', '昨天的', '昨天做完了'])
    expect(document.activeElement).toBe(area)
    // A poll with nothing new leaves what is there as it is, a selection in it included.
    const shown = v.root.querySelector('.wb-dispatch .wb-msg')
    v.update({ ...state, sent: [{ ...asked, ended: true, last: { ...older.last, summary: '清单没问题' } }, older] })
    expect(v.root.querySelector('.wb-dispatch .wb-msg')).toBe(shown)
  })

  it('dispatches from the remote row inspector keyed to the remote team handle', async () => {
    const { v, dispatchQuick } = bench()
    v.update(state)
    const card = openRemote(v)
    const form = card.querySelector('.wb-dispatch-form') as HTMLFormElement
    const area = form.querySelector('.wb-dispatch-text') as HTMLTextAreaElement
    area.value = 'across the mesh'
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(dispatchQuick).toHaveBeenCalledWith('dsh-host-ca0c0a8d', 'across the mesh'))
  })

  it('a refused dispatch surfaces the reason in the note', async () => {
    const dispatchQuick = vi.fn<() => Promise<{ ok: boolean; error?: string }>>(async () => ({ ok: false, error: 'rate limited: one quick dispatch per 5s per client' }))
    const v = createWorkbench({ now: () => NOW, abandon: vi.fn(async () => true), copy: vi.fn(async () => true), canvasOp: vi.fn(async () => true), dispatchQuick })
    document.body.appendChild(v.root)
    v.update(state)
    const card = openTeam(v)
    const form = card.querySelector('.wb-dispatch-form') as HTMLFormElement
    const area = form.querySelector('.wb-dispatch-text') as HTMLTextAreaElement, send = () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    const note = form.querySelector('.wb-dispatch-note')!, red = () => note.classList.contains('is-error')
    send() // with nothing written the caret goes to where it is written
    expect([document.activeElement === area, dispatchQuick.mock.calls.length]).toEqual([true, 0])
    area.value = 'too fast'
    send()
    await vi.waitFor(() => expect(text(note)).toContain('失败：rate limited'))
    expect([red(), area.value]).toEqual([true, 'too fast'])
    dispatchQuick.mockImplementationOnce(async () => ({ ok: true })); send()
    expect([text(note), red()]).toEqual(['派发中…', false])
    await vi.waitFor(() => expect(text(note)).toContain('已派发'))
    expect(red()).toBe(false)
  })

  it('hides the form entirely when the dep is absent (graceful degradation)', () => {
    const v = createWorkbench({ now: () => NOW, abandon: vi.fn(async () => true), copy: vi.fn(async () => true), canvasOp: vi.fn(async () => true) })
    document.body.appendChild(v.root)
    v.update(state)
    openTeam(v)
    expect(v.root.querySelector('.wb-dispatch')).toBeNull()
  })
})

describe('inline transcript (0.6.11)', () => {
  function openSession(v: ReturnType<typeof createWorkbench>): Element {
    const item = [...v.root.querySelectorAll('.wb-item-label')].find(n => text(n).includes('scout-01'))!
    item.click()
    // 0.6.13: session rows open the chat drawer (was the inspector card).
    const chat = v.root.querySelector('.wb-chat')!
    expect(chat.classList.contains('is-open')).toBe(true)
    return chat
  }

  it('renders the tail of a local session\u2019s log inline after selection', async () => {
    const { v, sessionLog } = bench()
    v.update(state)
    openSession(v)
    expect(sessionLog).toHaveBeenCalledWith('session-11111111-aaaa')
    await vi.waitFor(() => {
      const body = v.root.querySelector('.wb-chat-log')!
      expect(text(body)).toContain('检查默认 profile 插件')
      expect(text(body)).toContain('开始扫描插件列表')
    })
    // 2026-10-23 chat rewrite: turns are bubbles; the role rides a
    // screen-reader label (side + tint carry it visually).
    const roles = [...v.root.querySelectorAll('.wb-chat-log .wb-msg-who')].map(n => text(n))
    expect(roles).toEqual(['问', '答'])
    expect(v.root.querySelector('.wb-chat-log .wb-msg-user')).not.toBeNull()
    expect(v.root.querySelector('.wb-chat-log .wb-msg-assistant')).not.toBeNull()
  })
  it('serves the cached tail across poll remounts without refetching', async () => {
    const { v, sessionLog } = bench()
    v.update(state)
    openSession(v)
    await vi.waitFor(() => expect(v.root.querySelector('.wb-chat-log')!.textContent).toContain('开始扫描'))
    // The 3s poll never rebuilds the drawer; the transcript is not refetched.
    v.update({ ...state, sessions: [...state.sessions] })
    await vi.waitFor(() => expect(v.root.querySelector('.wb-chat-log')!.textContent).toContain('开始扫描'))
    expect(sessionLog).toHaveBeenCalledTimes(1)
    // Reopening the same session answers from the cache too.
    ;(v.root.querySelector('.wb-chat-close') as HTMLElement).click()
    openSession(v)
    expect(sessionLog).toHaveBeenCalledTimes(1)
    // The head's refresh button forces exactly one re-read.
    ;(v.root.querySelector('.wb-chat-refresh') as HTMLElement).click()
    await vi.waitFor(() => expect(sessionLog).toHaveBeenCalledTimes(2))
  })

  it('explains failure, and says so when the transcript dep is absent', async () => {
    const failing = vi.fn(async () => ({ ok: false, error: 'no log artifact for this session' }))
    const v = createWorkbench({ now: () => NOW, abandon: vi.fn(async () => true), copy: vi.fn(async () => true), canvasOp: vi.fn(async () => true), sessionLog: failing })
    document.body.appendChild(v.root)
    v.update(state)
    openSession(v)
    await vi.waitFor(() => expect(text(v.root.querySelector('.wb-chat-log'))).toContain('无法读取（no log artifact'))
    expect(v.root.querySelector('.wb-chat-log .wb-chat-empty.is-error')).not.toBeNull()

    const bare = createWorkbench({ now: () => NOW, abandon: vi.fn(async () => true), copy: vi.fn(async () => true), canvasOp: vi.fn(async () => true) })
    document.body.appendChild(bare.root)
    bare.update(state)
    const item = [...bare.root.querySelectorAll('.wb-item-label')].find(n => text(n).includes('scout-01'))!
    item.click()
    // No transcript is read; the ledger's owed row for this team still shows
    // (receipts are facts, independent of which deps are wired).
    expect(bare.root.querySelectorAll('.wb-chat-log .wb-msg').length).toBe(0)
    expect(text(bare.root.querySelector('.wb-chat-notice'))).toContain('本页未接入会话日志读取')
  })

  it('remote rows without the proxy dep keep the honest note instead of a transcript', () => {
    // 0.6.15: the proxy read face is opt-in — without the dep the chat says
    // where the records live instead of guessing.
    const v = createWorkbench({ now: () => NOW, abandon: vi.fn(async () => true), copy: vi.fn(async () => true), canvasOp: vi.fn(async () => true), sessionLog: vi.fn(async () => ({ ok: true, messages: [] })) })
    document.body.appendChild(v.root)
    v.update(state)
    const item = [...v.root.querySelectorAll('.wb-item-label')].find(n => text(n).includes('remote-host'))!
    item.click()
    expect(text(v.root.querySelector('.wb-chat'))).toContain('远端节点的对话记录在对端机器上')
    expect(v.root.querySelectorAll('.wb-chat-log .wb-msg').length).toBe(0)
  })
})

describe('local log archive section (0.6.12)', () => {
  it('lists archived sessions with no network row and opens their transcript', async () => {
    const { v, sessionLog } = bench()
    v.update(state)
    // The listing lands async; the section appears when rows resolve.
    await vi.waitFor(() => {
      const head = [...v.root.querySelectorAll('.wb-dir-head')].map(n => text(n))
      expect(head.join('|')).toContain('本机日志 · 1')
    })
    // Day bucket + relative time instead of a bare size.
    expect(text(v.root.querySelector('.wb-dir-day'))).toBe('今天')
    const logRow = [...v.root.querySelectorAll('.wb-item')].find(n => text(n).includes('888-archived'))!
    expect(text(logRow.querySelector('.wb-item-sub'))).toMatch(/^(刚刚|\d+ (分钟|小时|天)前) · [\d.]+ (B|KB|MB)$/)
    expect(logRow.classList.contains('is-untitled')).toBe(true)
    // The network row session-11111111-aaaa is deduplicated: only the
    // archived session-99998888-archived remains.
    const rows = [...v.root.querySelectorAll('.wb-item-label')].map(n => text(n))
    expect(rows.some(l => l.includes('888-archived'))).toBe(true)
    expect(rows.some(l => l.includes('1111-aaaa') && l.includes('KB'))).toBe(false)
    ;([...v.root.querySelectorAll('.wb-item')].find(n => text(n).includes('888-archived')) as HTMLElement).click()
    expect(text(v.root.querySelector('.wb-chat'))).toContain('只读日志')
    expect(sessionLog).toHaveBeenCalledWith('session-99998888-archived')
    await vi.waitFor(() => expect(text(v.root.querySelector('.wb-chat-log'))).toContain('开始扫描插件列表'))
    // A read-only log: no composer, an explicit read-only footer instead.
    expect(v.root.querySelector('.wb-chat .wb-dispatch-form')).toBeNull()
    expect(text(v.root.querySelector('.wb-chat-readonly'))).toContain('只读日志')
    // Opening it taught the directory its title (first user line).
    await vi.waitFor(() => {
      const titled = [...v.root.querySelectorAll('.wb-directory .wb-item')].find(n => text(n).includes('检查默认 profile 插件'))
      expect(titled).toBeDefined()
      expect(titled!.classList.contains('is-untitled')).toBe(false)
    })
  })

  it('counts the archive in the directory header and hides the section without the dep', async () => {
    const { v } = bench()
    v.update(state)
    await vi.waitFor(() => expect(text(v.root.querySelector('.wb-directory')).includes('本机日志 · 1')).toBe(true))
    expect(text(v.root.querySelector('.wb-tab[data-sec="directory"] .wb-tab-badge'))).toBe('1/2')
    const bare = createWorkbench({ now: () => NOW, abandon: vi.fn(async () => true), copy: vi.fn(async () => true), canvasOp: vi.fn(async () => true), sessionLog: vi.fn(async () => ({ ok: true, messages: [] })) })
    document.body.appendChild(bare.root)
    bare.update(state)
    await Promise.resolve()
    await Promise.resolve()
    const heads = [...bare.root.querySelectorAll('.wb-dir-head')].map(n => text(n))
    expect(heads.join('|')).not.toContain('本机日志')
  })
})

describe('node chat drawer (0.6.13)', () => {
  it('a board session pick opens the drawer with transcript and send form', async () => {
    const { v, sessionLog, dispatchQuick } = bench()
    v.update(state)
    v.openNodeChat('session-11111111-aaaa')
    const chat = v.root.querySelector('.wb-chat')!
    expect(chat.classList.contains('is-open')).toBe(true)
    expect(text(chat.querySelector('.wb-chat-title'))).toBe('scout-01')
    expect(text(chat.querySelector('.wb-chat-sub'))).toBe('dsh/11111111')
    expect(sessionLog).toHaveBeenCalledWith('session-11111111-aaaa')
    await vi.waitFor(() => expect(text(chat.querySelector('.wb-chat-log'))).toContain('开始扫描插件列表'))
    // The chat face carries its own send form (read + reply in one place).
    const form = chat.querySelector('.wb-dispatch-form') as HTMLFormElement
    ;(form.querySelector('.wb-dispatch-text') as HTMLTextAreaElement).value = 'board hello'
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(dispatchQuick).toHaveBeenCalledWith('dsh/11111111', 'board hello'))
  })

  it('a board peer pick without the proxy dep shows the honest cross-host note', () => {
    // 0.6.15: with remoteSessionLog wired the peer face becomes a drill-down
    // (see the 0.6.15 describe); the honest note remains the no-dep fallback.
    const sessionLog = vi.fn(async () => ({ ok: true, messages: [] }))
    const v = createWorkbench({ now: () => NOW, abandon: vi.fn(async () => true), copy: vi.fn(async () => true), canvasOp: vi.fn(async () => true), sessionLog })
    document.body.appendChild(v.root)
    v.update(state)
    v.openNodeChat('peer-10.20.30.11:13080')
    const chat = v.root.querySelector('.wb-chat')!
    expect(chat.classList.contains('is-open')).toBe(true)
    expect(text(chat.querySelector('.wb-chat-title'))).toBe('http://10.20.30.11:13080')
    expect(text(chat)).toContain('会话记录存放在对端机器上')
    expect(chat.querySelectorAll('.wb-chat-log .wb-msg').length).toBe(0)
    expect(sessionLog).not.toHaveBeenCalled()
  })

  it('the card of a session on another host opens its conversation, also when it is known by more than its address', () => {
    const { v } = bench()
    const far = { team: 'dsh/77778888', name: '远端物流', via: 'http://10.20.30.11:13080' }
    const title = (id: string): string | undefined => { v.openNodeChat(id); return v.root.querySelector('.wb-chat.is-open .wb-chat-title')?.textContent ?? undefined }
    v.update({ ...state, remote: [far] })
    expect(title('member-dsh-77778888')).toBe('远端物流')
    v.update({ ...state, remote: [{ ...far, memberRef: 'dsh/77778888@a1b2c3d4', name: '远端物流二' }] })
    expect(title('member-dsh-77778888-a1b2c3d4')).toBe('远端物流二')
    expect(text(v.root.querySelector('.wb-chat-sub'))).toBe('dsh/77778888')
  })

  it('an unknown pick is a no-op and the drawer survives poll remounts', async () => {
    const { v } = bench()
    v.update(state)
    v.openNodeChat('session-00000000-zzzz')
    expect(v.root.querySelector('.wb-chat')!.classList.contains('is-open')).toBe(false)
    // Open a real one, then feed the 3s poll: the drawer re-renders in place.
    v.openNodeChat('session-22222222-bbbb')
    expect(v.root.querySelector('.wb-chat.is-open')).not.toBeNull()
    v.update({ ...state, sessions: [...state.sessions] })
    expect(v.root.querySelector('.wb-chat.is-open')).not.toBeNull()
    expect(text(v.root.querySelector('.wb-chat-title'))).toBe('cold-02')
  })
})

describe('remote chat through the proxy (0.6.15)', () => {
  it('a remote row loads its transcript via remoteSessionLog(team) in the drawer', async () => {
    const { v, remoteSessionLog } = bench()
    v.update(state)
    const item = [...v.root.querySelectorAll('.wb-item-label')].find(n => text(n).includes('remote-host'))!
    item.click()
    const chat = v.root.querySelector('.wb-chat')!
    expect(chat.classList.contains('is-open')).toBe(true)
    // Card metadata rides the chat head area (0.6.15 moved the remote card).
    expect(text(chat)).toContain('node 10.20.30.11')
    await vi.waitFor(() => expect(remoteSessionLog).toHaveBeenCalledWith({ team: 'dsh-host-ca0c0a8d' }))
    await vi.waitFor(() => {
      const body = chat.querySelector('.wb-chat-log')!
      expect(text(body)).toContain('评审一下这个 PR')
      expect(text(body)).toContain('已读 diff，开始评审')
    })
  })

  it('a peer pick drills: session list from the peer, then the picked transcript, then back', async () => {
    const { v, remoteSessionLog } = bench()
    v.update(state)
    v.openNodeChat('peer-10.20.30.11:13080')
    const chat = v.root.querySelector('.wb-chat')!
    expect(chat.classList.contains('is-open')).toBe(true)
    // Phase 1: the listing (via the proxy, never a direct dial).
    await vi.waitFor(() => expect(remoteSessionLog).toHaveBeenCalledWith({ peer: 'http://10.20.30.11:13080' }))
    await vi.waitFor(() => {
      const rows = [...chat.querySelectorAll('.wb-chat-session')].map(n => text(n))
      expect(rows.some(r => r.includes('-peer'))).toBe(true)
    })
    expect((chat.querySelector('.wb-chat-back') as HTMLElement).hidden).toBe(true)
    // Phase 2: pick a session → transcript keyed peer:url:id.
    ;(chat.querySelector('.wb-chat-session') as HTMLElement).click()
    await vi.waitFor(() => expect(remoteSessionLog).toHaveBeenLastCalledWith({ peer: 'http://10.20.30.11:13080', id: 'session-77777777-peer' }))
    await vi.waitFor(() => expect(text(chat.querySelector('.wb-chat-log'))).toContain('对端会话正文'))
    // Phase 3: back to the listing through the head's back button.
    const backBtn = chat.querySelector('.wb-chat-back') as HTMLElement
    expect(backBtn.hidden).toBe(false)
    backBtn.click()
    await vi.waitFor(() => {
      const rows = [...chat.querySelectorAll('.wb-chat-session')].map(n => text(n))
      expect(rows.some(r => r.includes('-peer'))).toBe(true)
    })
  })

  it('a peer listing failure surfaces the proxy error inline', async () => {
    const failing = vi.fn(async () => ({ ok: false, error: 'remote log unavailable — http://10.20.30.11:13080' }))
    const v = createWorkbench({ now: () => NOW, abandon: vi.fn(async () => true), copy: vi.fn(async () => true), canvasOp: vi.fn(async () => true), remoteSessionLog: failing })
    document.body.appendChild(v.root)
    v.update(state)
    v.openNodeChat('peer-10.20.30.11:13080')
    const chat = v.root.querySelector('.wb-chat')!
    await vi.waitFor(() => expect(text(chat)).toContain('无法读取（remote log unavailable'))
  })
})

describe('chat UI conventions (0.6.17)', () => {
  function openScoutChat(v: ReturnType<typeof createWorkbench>): HTMLElement {
    const item = [...v.root.querySelectorAll('.wb-item-label')].find(n => text(n).includes('scout-01'))!
    item.click()
    return v.root.querySelector('.wb-chat') as HTMLElement
  }

  it('Enter sends, Shift+Enter inserts a newline instead', async () => {
    const { v, dispatchQuick } = bench()
    v.update(state)
    const chat = openScoutChat(v)
    const area = chat.querySelector('.wb-dispatch-text') as HTMLTextAreaElement
    area.focus()
    area.value = 'enter line'
    area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(dispatchQuick).toHaveBeenCalledWith('dsh/11111111', 'enter line'))
    // Shift+Enter: soft newline, no submit.
    dispatchQuick.mockClear()
    area.value = 'first'
    area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }))
    expect(dispatchQuick).not.toHaveBeenCalled()
    expect(area.value).toBe('first')
    // IME composition is never hijacked: a composing Enter does not submit.
    area.value = ' composing'
    area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true }))
    expect(dispatchQuick).not.toHaveBeenCalled()
  })

  it('clears the composer after a successful send and keeps focus through poll remounts', async () => {
    const { v, dispatchQuick } = bench()
    v.update(state)
    const chat = openScoutChat(v)
    const area = chat.querySelector('.wb-dispatch-text') as HTMLTextAreaElement
    expect(document.activeElement).toBe(area)
    area.value = 'clear me'
    area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(text(v.root.querySelector('.wb-dispatch-note'))).toContain('已派发'))
    expect(area.value).toBe('')
    // The 3s poll remounts the drawer; the cached form node keeps focus —
    // this is the focus-loss bug the owner hit.
    expect(document.activeElement).toBe(area)
    v.update({ ...state, sessions: [...state.sessions] })
    const areaAfter = v.root.querySelector('.wb-dispatch-text') as HTMLTextAreaElement
    expect(areaAfter).toBe(area)
    expect(document.activeElement).toBe(areaAfter)
    // Caret position survives the poll too — typing continues in place.
    areaAfter.value = 'typing more'
    areaAfter.setSelectionRange(4, 4)
    v.update({ ...state, sessions: [...state.sessions] })
    const areaThird = v.root.querySelector('.wb-dispatch-text') as HTMLTextAreaElement
    expect(document.activeElement).toBe(areaThird)
    expect(areaThird.selectionStart).toBe(4)
  })

  it('Escape that drops a word being typed with an input method leaves the conversation open', () => {
    const { v } = bench()
    v.update(state)
    const chat = openScoutChat(v)
    const composing = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true })
    chat.querySelector('.wb-dispatch-text')!.dispatchEvent(composing)
    expect([chat.classList.contains('is-open'), composing.defaultPrevented]).toEqual([true, false])
  })

  it('Escape closes the drawer; focus lands in the composer on open only', () => {
    const { v } = bench()
    v.update(state)
    const chat = openScoutChat(v)
    expect(chat.classList.contains('is-open')).toBe(true)
    const area = chat.querySelector('.wb-dispatch-text') as HTMLTextAreaElement
    expect(document.activeElement).toBe(area)
    area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    expect(chat.classList.contains('is-open')).toBe(false)
  })

  it('the conversation is shown by default and its scroll position survives polls', async () => {
    const { v } = bench()
    v.update(state)
    const chat = openScoutChat(v)
    await vi.waitFor(() => expect(text(chat.querySelector('.wb-chat-log'))).toContain('开始扫描插件列表'))
    // User ruling 2026-10-23 (reverses b324460's folded default for this face):
    // no fold toggle, the thread is the conversation.
    expect([...chat.querySelectorAll('button')].some(b => text(b) === '展开取证')).toBe(false)
    const thread = chat.querySelector('.wb-chat-thread') as HTMLElement
    expect(thread.getAttribute('role')).toBe('log')
    // The user scrolled up while reading; the poll fires. The drawer is
    // never rebuilt, so the same node keeps the same position.
    thread.scrollTop = 120
    thread.dispatchEvent(new Event('scroll', { bubbles: false }))
    v.update({ ...state, sessions: [...state.sessions] })
    await new Promise(resolve => { requestAnimationFrame(() => { resolve(null) }) })
    expect(v.root.querySelector('.wb-chat .wb-chat-thread')).toBe(thread)
    expect(thread.scrollTop).toBe(120)
  })

  it('shows why owner settings could not be read instead of hanging on reading, and updates hosts list in place without losing focus', async () => {
    const ownerSettingsRead = vi.fn(async () => ({ ok: false, error: '答复读不出来（HTTP 502）' }))
    const ownerSettingsWrite = vi.fn(async () => ({ ok: true }))
    const { v } = bench({ ownerSettingsRead, ownerSettingsWrite })
    v.update(state)
    // Open owner settings drawer via its gear button
    const btn = [...v.root.querySelectorAll('button')].find(b => b.textContent?.includes('⚙') || b.title.includes('设置') || b.getAttribute('aria-label')?.includes('设置'))!
    btn.click()
    await vi.waitFor(() => expect(v.root.textContent).toContain('没读到：答复读不出来（HTTP 502）'))
    // Switch to hosts tab and verify in-place update preserves row DOM identity & focus
    const hostsTab = [...v.root.querySelectorAll('button')].find(b => b.textContent?.includes('主机'))!
    hostsTab.click()
    const row = v.root.querySelector<HTMLElement>('.wb-host-row')!, parts = [...row.children], listens = vi.spyOn(row, 'addEventListener')
    row.focus()
    expect(document.activeElement).toBe(row)
    v.update({ ...state, peers: [...state.peers] })
    expect(v.root.querySelector('.wb-host-row')).toBe(row)
    expect(document.activeElement).toBe(row)
    expect([...row.children].filter((part, at) => part === parts[at])).toHaveLength(parts.length) // text marked in it stays marked
    expect(listens).not.toHaveBeenCalled() // a page that is open all day does not gather listeners
  })
})
