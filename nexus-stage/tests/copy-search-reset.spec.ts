// @vitest-environment jsdom
// What the 待办 tab says after a copy, a directory that shows nothing, the board's search box and its legend.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWorkbench, type StateBody } from '../src/workbench.ts'
import { createPlanningSearch } from '../src/planning-search.ts'
import { createLegend } from '../src/planning-legend.ts'

const mounted: Array<() => void> = []
afterEach(() => {
  while (mounted.length > 0) (mounted.pop() as () => void)()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const NOW = 2 * 60 * 60_000

const STATE: StateBody = {
  version: '0.8.24',
  sessions: [{ id: 's1', label: 'alpha', team: 'dsh/11111111', name: 'scout-01', joined: true, live: true }],
  tasks: [{ taskId: 'direct-stale01', team: 'dsh/11111111', peer: 'local', startedAt: NOW - 90 * 60_000, status: 'pending', direction: 'outbound', receiptExpected: true, brief: '核对报告' }],
  tasksDead: [{ taskId: 'direct-dead01', team: 'dsh/11111111', peer: 'local', startedAt: NOW - 26 * 60 * 60_000, deadAt: NOW - 60_000, reason: 'unconsumed', brief: '旧任务' }],
  canvas: { teams: [{ name: 'core', team: 'dsh/canvas/core', members: [{ id: 's1', live: true, joined: true }] }] },
}

describe('the 待办 tab and the directory', () => {
  function mountWb(copies = true) {
    const copy = vi.fn(async () => copies)
    const boardRoot = document.createElement('div')
    const wb = createWorkbench({
      now: () => NOW,
      abandon: vi.fn(async () => true),
      canvasOp: vi.fn(async () => true),
      copy,
      board: { root: boardRoot, activate: vi.fn(), deactivate: vi.fn(), available: () => true },
    })
    document.body.appendChild(wb.root)
    mounted.push(() => { wb.dispose(); wb.root.remove() })
    wb.update(STATE)
    return { wb, copy }
  }

  it('says that a reminder and a draft were copied, what a draft still lacks, and leads from dead letters to 台账', async () => {
    vi.useFakeTimers()
    const { wb, copy } = mountWb()
    wb.selectTab('plan')

    const planPanel = wb.root.querySelector('#wb-panel-plan')!
    const nudgeBtn = [...planPanel.querySelectorAll('button')].find(b => b.textContent === '复制催办')!
    nudgeBtn.click()
    expect(copy).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(nudgeBtn.textContent).toBe('已复制')
    vi.advanceTimersByTime(1700)
    expect(nudgeBtn.textContent).toBe('复制催办')

    // Draft validation: missing target then missing message
    const draftBtn = [...planPanel.querySelectorAll('button')].find(b => b.textContent === '复制任务书')!
    const select = planPanel.querySelector<HTMLSelectElement>('.wb-select')!
    const area = planPanel.querySelector<HTMLTextAreaElement>('.wb-textarea')!
    const note = planPanel.querySelector<HTMLElement>('.wb-draft-note')!

    draftBtn.click()
    expect(note.textContent).toContain('请先选择目标队')
    expect(document.activeElement).toBe(select)

    select.value = 'dsh/11111111'
    select.dispatchEvent(new Event('change'))
    expect(note.textContent).toBe('')
    draftBtn.click()
    expect(note.textContent).toContain('请先填写任务正文')
    expect(document.activeElement).toBe(area)

    area.value = '完成巡检并回执'
    area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true, bubbles: true }))
    expect(copy).toHaveBeenCalledTimes(1)
    area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))
    expect(copy).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(0)
    expect(note.textContent).toContain('已复制任务书')
    expect(note.classList.contains('is-ok')).toBe(true)

    // Dead-letter action jumps straight to ledger tab
    const goLedger = [...planPanel.querySelectorAll('button')].find(b => b.textContent === '去台账')!
    goLedger.click()
    expect(wb.root.querySelector('#wb-tab-ledger')!.getAttribute('aria-selected')).toBe('true')
  })

  it('says so when the browser did not copy', async () => {
    const { wb } = mountWb(false)
    wb.selectTab('plan')
    const plan = wb.root.querySelector('#wb-panel-plan')!, button = (text: string) => [...plan.querySelectorAll('button')].find(b => b.textContent === text)!
    const nudge = button('复制催办')
    nudge.click()
    await vi.waitFor(() => expect(nudge.textContent).toBe('没复制成'))
    plan.querySelector<HTMLSelectElement>('.wb-select')!.value = 'dsh/11111111'
    plan.querySelector<HTMLTextAreaElement>('.wb-textarea')!.value = '完成巡检并回执'
    button('复制任务书').click()
    await vi.waitFor(() => expect(plan.querySelector('.wb-draft-note.is-warn')!.textContent).toContain('没复制成'))
  })

  it('the filters say which is on, Escape clears the search, and a directory that shows nothing offers to show everything', () => {
    const { wb } = mountWb()
    wb.selectTab('directory')
    const allChip = wb.root.querySelector<HTMLButtonElement>('.wb-filter[data-filter="all"]')!
    const remoteChip = wb.root.querySelector<HTMLButtonElement>('.wb-filter[data-filter="remote"]')!
    expect(allChip.getAttribute('aria-pressed')).toBe('true')
    expect(remoteChip.getAttribute('aria-pressed')).toBe('false')

    const search = wb.root.querySelector<HTMLInputElement>('.wb-search')!
    search.value = 'no-such-node-xyz'
    search.dispatchEvent(new Event('input'))
    expect(wb.root.querySelector('.wb-dir-empty')!.textContent).toContain('无匹配条目')
    const resetBtn = wb.root.querySelector<HTMLButtonElement>('.wb-dir-reset')!
    expect(resetBtn.hidden).toBe(false)
    wb.update({ ...STATE })
    expect(wb.root.querySelector('.wb-dir-reset')).toBe(resetBtn) // a poll leaves it under the pointer
    resetBtn.click()
    expect(search.value).toBe('')
    expect(wb.root.querySelectorAll('.wb-directory .wb-item').length).toBeGreaterThan(0)

    search.value = 'scout'
    search.dispatchEvent(new Event('input'))
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(search.value).toBe('')
  })
})

describe('the search box of the board and its legend', () => {
  it('tells a screen reader its list and what is highlighted, says when nothing matches, and a poll neither moves the highlight nor opens a list that was left', () => {
    const picked: string[] = []
    const w = createPlanningSearch({ onPick: id => picked.push(id) })
    document.body.appendChild(w.root)
    mounted.push(() => w.root.remove())
    const rows = [
      { id: 'n1', name: 'Alpha', team: 'dsh/11111111' },
      { id: 'n2', name: 'Beta', team: 'dsh/22222222' },
    ]
    w.setIndex(rows)
    const input = w.root.querySelector<HTMLInputElement>('.p-search-input')!
    const list = w.root.querySelector<HTMLElement>('.p-search-list')!
    expect(input.getAttribute('role')).toBe('combobox')
    expect(input.getAttribute('aria-expanded')).toBe('false')
    expect(input.getAttribute('aria-controls')).toBe(list.id)
    expect(list.getAttribute('role')).toBe('listbox')

    input.focus()
    input.value = 'dsh/'
    input.dispatchEvent(new Event('input'))
    expect(input.getAttribute('aria-expanded')).toBe('true')
    const opts = [...list.querySelectorAll<HTMLElement>('[role="option"]')]
    expect(opts).toHaveLength(2)
    expect(opts[0]!.getAttribute('aria-selected')).toBe('true')
    expect(input.getAttribute('aria-activedescendant')).toBe(opts[0]!.id)

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    const optsAfter = [...list.querySelectorAll<HTMLElement>('[role="option"]')]
    expect(optsAfter[1]!.getAttribute('aria-selected')).toBe('true')
    expect(input.getAttribute('aria-activedescendant')).toBe(optsAfter[1]!.id)

    w.setIndex([{ id: 'n0', name: 'Aardvark', team: 'dsh/00000000' }, ...rows])
    expect(list.querySelector('.active')!.textContent).toContain('Beta')

    input.value = 'zzzz-missing'
    input.dispatchEvent(new Event('input'))
    expect(list.style.display).toBe('block')
    expect(list.querySelector('.p-search-empty')!.textContent).toBe('无匹配节点')
    expect(list.querySelectorAll('.p-search-hit')).toHaveLength(0)

    input.blur()
    expect(list.style.display).toBe('none')
    w.setIndex(rows)
    expect(list.style.display).toBe('none')
    expect(input.getAttribute('aria-expanded')).toBe('false')
  })

  it('the legend names the four kinds of lines and the keys of the board', () => {
    const legend = createLegend()
    expect(legend.querySelectorAll('.p-legend-rows > span')).toHaveLength(4)
    const keys = [...legend.querySelectorAll('.p-legend-keys kbd')].map(k => k.textContent)
    expect(keys).toEqual(['0', 'Ctrl+K', '回车', 'G', 'Ctrl+Z', 'Space+拖'])
  })
})
