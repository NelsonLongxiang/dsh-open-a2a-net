// @vitest-environment jsdom
/**
 * - Decision cards: the recommended answer stands out, Ctrl+Enter confirms, a drag over the card does not flicker, and a
 *   decision made by an observer looks like a card.
 * - The conversation drawer: 刷新 belongs to what is shown, and closing takes the focus back to where it was opened from.
 * - The team settings: one look for drop-downs and tick boxes, and a number keyboard for numbers.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDecisionsGroup } from '../src/wb-decisions.ts'
import { createChatDrawer, type ChatTarget } from '../src/wb-chat.ts'
import { buildTeamFields } from '../src/wb-superagent-settings.ts'

const mounted: Array<() => void> = []
afterEach(() => {
  while (mounted.length > 0) (mounted.pop() as () => void)()
  vi.restoreAllMocks()
})

describe('decision cards', () => {
  it('applies primary button class, data-level, radiogroup label, Ctrl+Enter submit, and styles observerResult cards', async () => {
    const decide = vi.fn(async () => ({ status: 200, body: { ok: true } }))
    const group = createDecisionsGroup({
      list: async () => ({
        decisions: [
          { id: 'd-p2', teamId: '', team: 'ops', question: '是否发布？', level: 'P2', options: ['发布', '暂缓'], recommended: '发布', source: 'router' },
          { id: 'd-p0', teamId: '', team: 'ops', question: '是否开放权限？', level: 'P0', options: ['允许', '拒绝'], recommended: '拒绝', source: 'router' },
        ],
        observerDecisions: [
          {
            id: 'd-obs', teamId: '', team: 'ops', question: '自动处理项', level: 'P3', options: ['同意', '拒绝'], recommended: '同意', source: 'observer',
            observerResult: { generation: 'g1', name: 'obs-1', role: 'observer', at: '2026-12-23T00:00:00Z', state: 'applied', option: '同意', reason: '符合规则', canCorrect: true, controlOptions: ['暂停'] },
          },
        ],
      }),
      decide,
      stage: async () => ({ ref: '[A2A file] v1' }),
    })
    document.body.appendChild(group.root)
    mounted.push(() => group.root.remove())
    await group.refresh()

    const p2 = group.root.querySelector<HTMLElement>('[data-card="d-p2"]')!
    const approve = p2.querySelector<HTMLButtonElement>('.wb-sa-approve')!
    expect(approve.classList.contains('wb-btn-primary')).toBe(true)
    expect(p2.querySelector<HTMLElement>('.wb-sa-level')!.dataset.level).toBe('P2')
    expect(p2.querySelector('[role="radiogroup"]')!.getAttribute('aria-label')).toBe('决策选项')

    const p0 = group.root.querySelector<HTMLElement>('[data-card="d-p0"]')!
    expect(p0.querySelector<HTMLElement>('.wb-sa-level')!.dataset.level).toBe('P0')

    // Drag-leave to a child node must not clear is-dragging
    p0.classList.add('is-dragging')
    const child = p0.querySelector<HTMLElement>('.wb-sa-decision-question')!
    const leaveChild = new Event('dragleave', { bubbles: true })
    Object.defineProperty(leaveChild, 'relatedTarget', { value: child })
    p0.dispatchEvent(leaveChild)
    expect(p0.classList.contains('is-dragging')).toBe(true)

    // Ctrl+Enter submits once words satisfy confirmation
    const words = p0.querySelector<HTMLTextAreaElement>('.wb-sa-decision-note')!
    words.value = '暂不开放'
    words.dispatchEvent(new Event('input'))
    words.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, repeat: true })) // held down since elsewhere
    expect(decide).not.toHaveBeenCalled()
    words.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))
    await vi.waitFor(() => expect(decide).toHaveBeenCalledWith(expect.objectContaining({ id: 'd-p0', how: 'choose', note: '暂不开放' })))

    // Observer result card uses card chrome and explicit button types
    const obs = group.root.querySelector<HTMLElement>('[data-card="d-obs"]')!
    expect(obs.classList.contains('wb-led-card')).toBe(true)
    expect(obs.classList.contains('wb-sa-decision-card')).toBe(true)
    for (const btn of obs.querySelectorAll('button')) {
      expect(btn.type).toBe('button')
    }
  })
})

describe('the conversation drawer', () => {
  /** Reads are answered by hand: `answer(id)` answers every one asked for that session so far. */
  function mountChat() {
    const asked: Array<{ id: string; answer(): void }> = []
    const drawer = createChatDrawer({
      now: () => 10_000,
      sessionLog: id => new Promise(resolve => { asked.push({ id, answer: () => resolve({ ok: true, messages: [{ role: 'user', text: 'hello' }] }) }) }),
      dispatchQuick: async () => ({ ok: true }),
    })
    const rows = ['a', 'b'].map(id => { const row = document.createElement('button'); row.id = id; return row })
    const elsewhere = document.createElement('select')
    document.body.append(...rows, elsewhere, drawer.root)
    mounted.push(() => { for (const row of rows) row.remove(); elsewhere.remove(); drawer.root.remove() })
    const chat = (id: string): ChatTarget => ({ kind: 'session', id, title: id, sub: `dsh/${id}`, team: `dsh/${id}`, live: true })
    return {
      drawer, elsewhere, refresh: drawer.root.querySelector<HTMLButtonElement>('.wb-chat-refresh')!,
      /** Opens it from its row in the directory, as a click there does. */
      open(id: string): void { rows.find(row => row.id === id)!.focus(); drawer.open(chat(id)) },
      openFromBoard(id: string): void { (document.activeElement as HTMLElement).blur(); drawer.open(chat(id)) },
      reads: (): string[] => asked.map(row => row.id),
      answer: (id: string): void => { for (const row of asked) if (row.id === id) row.answer() },
      writing: (): boolean => document.activeElement === drawer.root.querySelector('.wb-dispatch-text'),
    }
  }

  it('names what 会话详情 opens', () => {
    const { drawer } = mountChat()
    const info = drawer.root.querySelector('.wb-chat-info')!
    expect(info.id).not.toBe('')
    expect(drawer.root.querySelector('.wb-chat-info-btn')!.getAttribute('aria-controls')).toBe(info.id)
  })

  it('刷新 waits for the read of what is shown, keeps the focus meanwhile, and does not wait for another one\'s', async () => {
    const m = mountChat()
    const busy = (): string | null => m.refresh.getAttribute('aria-busy')
    m.open('b')
    m.answer('b')
    await vi.waitFor(() => expect(busy()).toBe('false'))
    m.open('a')
    expect(busy()).toBe('true')
    m.refresh.focus()
    m.refresh.click()
    expect([m.reads(), document.activeElement === m.refresh]).toEqual([['b', 'a'], true])

    m.open('b') // read already; the other one is still on its way
    expect(busy()).toBe('false')
    m.refresh.click()
    expect([m.reads(), busy()]).toEqual([['b', 'a', 'b'], 'true'])
    m.answer('a')
    await new Promise(resolve => { setTimeout(resolve) })
    expect(busy()).toBe('true')
    m.answer('b')
    await vi.waitFor(() => expect(busy()).toBe('false'))
  })

  it('closing gives the focus back to where the shown one was opened from, and takes it from nobody', () => {
    const m = mountChat()
    m.open('a')
    m.open('b')
    expect(m.writing()).toBe(true)
    m.drawer.close()
    expect(document.activeElement!.id).toBe('b')

    m.open('a')
    m.elsewhere.focus()
    m.drawer.close()
    expect(document.activeElement).toBe(m.elsewhere)
  })

  it('opened with nothing focused, as from the board: the focus does not stay in the closed drawer', () => {
    const m = mountChat()
    m.openFromBoard('a')
    expect(m.writing()).toBe(true)
    m.drawer.close()
    expect(document.activeElement).toBe(document.body)
  })
})

describe('team settings', () => {
  it('uses .wb-sa-select for intake, .wb-sa-opt-check for checkboxes, and numeric inputMode on integer fields', () => {
    const built = buildTeamFields({ members: [], remoteMembers: [] }, id => id, vi.fn())
    const wrap = document.createElement('div')
    wrap.append(...built.nodes)

    const intake = wrap.querySelector<HTMLSelectElement>('select[aria-label="哪些 Issue 算需求"]')!
    expect(intake.classList.contains('wb-sa-select')).toBe(true)
    expect(wrap.querySelectorAll('.wb-sa-opt-check').length).toBeGreaterThanOrEqual(7)
    expect(wrap.querySelectorAll('.wb-sa-check').length).toBe(0)

    for (const label of [
      '同时进行的工单上限',
      '凭据访问提醒：多少分钟没人处理就自动按「知道了」结卡（0 表示不自动）',
      '等多少分钟没人处理再自动采纳（15–1440）',
      '每小时最多自动采纳几张（1–60）',
      '每小时观察者代决上限（1–60）',
    ]) {
      expect(wrap.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!.inputMode).toBe('numeric')
    }
  })
})
