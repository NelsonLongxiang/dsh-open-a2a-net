// @vitest-environment jsdom
// The team page and the 主机 page with the keyboard, and what they tell a screen reader.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSuperagentPane, type SaState } from '../src/wb-superagent.ts'
import { createHostPairingsPanel } from '../src/wb-host-pairings.ts'

const mounted: Array<() => void> = []
afterEach(() => {
  while (mounted.length > 0) (mounted.pop() as () => void)()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const BASE_STATE: SaState = {
  settings: { canvas: 'ops', router: 'session-r', members: ['session-a'], acceptMode: 'observe', paused: false, sources: { workbench: true, a2a: false }, remoteMembers: [] },
  policyVersion: 'v1',
  canvases: ['ops', 'lab'],
  a2a: { enabled: false, address: null, health: {} },
  executor: { bindings: [] },
  threads: [],
  tickets: [],
}

describe('the team page', () => {
  it('moves between its views with the arrow keys, Home and End, and says whether the form for a new team is open', () => {
    const pane = createSuperagentPane({ act: vi.fn(async () => ({ ok: true })), refresh: vi.fn(), selectTeam: vi.fn(), addTeam: vi.fn(async () => ({ ok: true, id: 'lab' })) })
    document.body.appendChild(pane.root)
    mounted.push(() => pane.root.remove())
    pane.update(BASE_STATE, [{ id: 'session-r', name: 'router', joined: true, live: true }], Date.now())

    const tabs = [...pane.root.querySelectorAll<HTMLButtonElement>('.wb-sa-nav [role="tab"]')]
    expect(tabs[0]!.tabIndex).toBe(0)
    expect(tabs[1]!.tabIndex).toBe(-1)

    const nav = pane.root.querySelector<HTMLElement>('.wb-sa-nav')!
    nav.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('true')
    expect(tabs[1]!.tabIndex).toBe(0)
    expect(document.activeElement).toBe(tabs[1])

    nav.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    expect(tabs[tabs.length - 1]!.getAttribute('aria-selected')).toBe('true')

    nav.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true')

    const addBtn = [...pane.root.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === '新增团队')!
    expect(addBtn.getAttribute('aria-expanded')).toBe('false')
    addBtn.click()
    expect(addBtn.getAttribute('aria-expanded')).toBe('true')
    addBtn.click()
    expect(addBtn.getAttribute('aria-expanded')).toBe('false')
  })

  it('shuts the results of a search when they are left or on Escape, and sends a request once with Ctrl+Enter, however long it is held', async () => {
    let answer = (_: { ok: boolean; error?: string }): void => {}
    const act = vi.fn(() => new Promise<{ ok: boolean }>(resolve => { answer = resolve }))
    const pane = createSuperagentPane({
      act,
      refresh: vi.fn(),
      search: vi.fn(async () => ({ ok: true, results: [{ kind: 'ticket', id: 't1', title: '巡检工单' }] })),
    })
    document.body.appendChild(pane.root)
    mounted.push(() => pane.root.remove())
    pane.update(BASE_STATE, [], Date.now())

    const search = pane.root.querySelector<HTMLInputElement>('.wb-sa-search')!
    const drop = pane.root.querySelector<HTMLElement>('.wb-sa-drop')!
    expect(drop.getAttribute('role')).toBe('listbox')
    expect(search.getAttribute('aria-expanded')).toBe('false')

    search.value = '巡检'
    search.dispatchEvent(new Event('input'))
    await vi.waitFor(() => expect(drop.hidden).toBe(false))
    expect(search.getAttribute('aria-expanded')).toBe('true')
    const hit = drop.querySelector<HTMLButtonElement>('[role="option"]')!
    search.focus()
    hit.focus()
    expect(drop.hidden).toBe(false)
    hit.blur()
    expect(drop.hidden).toBe(true)

    search.focus()
    search.dispatchEvent(new Event('input'))
    await vi.waitFor(() => expect(drop.hidden).toBe(false))
    drop.querySelector<HTMLButtonElement>('[role="option"]')!.focus()
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(document.activeElement).toBe(search)
    expect(drop.hidden).toBe(true)
    expect(search.value).toBe('')
    expect(search.getAttribute('aria-expanded')).toBe('false')

    // Ctrl+Enter submits from request textarea
    pane.select('request')
    const box = pane.root.querySelector<HTMLTextAreaElement>('textarea[aria-label="需求内容"]')!
    box.value = '补充前端无障碍验收'
    const press = (repeat = false): void => { box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, repeat })) }
    press(); press(); press()
    expect(act.mock.calls).toEqual([[{ action: 'request', text: '补充前端无障碍验收' }]])
    answer({ ok: false, error: '总工不在' })
    await vi.waitFor(() => expect(pane.root.textContent).toContain('总工不在'))
    await new Promise(resolve => { setTimeout(resolve, 0) })
    press(true); press(true)
    expect(act).toHaveBeenCalledTimes(1) // the key is still down
    press()
    expect(act).toHaveBeenCalledTimes(2) // pressed again
  })

  it('an answer that comes after the search was left shows nothing', async () => {
    let answer!: (out: { results: unknown[] }) => void
    const pane = createSuperagentPane({ act: vi.fn(async () => ({ ok: true })), search: () => new Promise(resolve => { answer = resolve }) })
    document.body.appendChild(pane.root)
    mounted.push(() => pane.root.remove())
    pane.update(BASE_STATE, [], Date.now())
    const search = pane.root.querySelector<HTMLInputElement>('[role="combobox"]')!
    const drop = pane.root.querySelector<HTMLElement>('.wb-sa-drop')!
    expect(search.getAttribute('aria-controls')).toBe(drop.id)
    search.focus()
    search.value = '补货'
    search.dispatchEvent(new Event('input'))
    await vi.waitFor(() => expect(answer).toBeDefined())
    search.blur()
    answer({ results: [{ kind: 'ticket', title: '补货单' }] })
    await new Promise(resolve => { setTimeout(resolve, 0) })
    expect(drop.hidden).toBe(true)
  })
})

describe('the 主机 page', () => {
  it('names its fields, tells what came of an action, and reads an invite on Enter', async () => {
    const panel = createHostPairingsPanel({
      read: vi.fn(async () => ({
        status: 200,
        body: {
          ok: true,
          own: { hostId: 'h1', team: 'dsh', fp8: '11223344', fingerprint: 'a'.repeat(64), addresses: ['http://127.0.0.1:13080'] },
          autoAdmit: false,
          canLinkCheck: true,
          pending: [],
          paired: { ok: true, peers: [] },
        },
      })),
      act: vi.fn(async () => ({ status: 200, body: { ok: true } })),
      copy: async () => true,
    })
    document.body.appendChild(panel.root)
    mounted.push(() => panel.root.remove())
    await panel.refresh()

    const status = panel.root.querySelector<HTMLElement>('.wb-sa-status')!
    expect(status.getAttribute('role')).toBe('status')

    const inviteInput = panel.root.querySelector<HTMLInputElement>('.wb-host-pair-invite-input')!
    expect(inviteInput.getAttribute('aria-label')).toBe('对端一次性邀请')
    expect(panel.root.querySelector('.wb-host-pair-route')!.getAttribute('aria-label')).toBe('配对路线')

    inviteInput.value = 'not-json'
    inviteInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect([status.getAttribute('role'), status.textContent]).toEqual(['alert', '读不出对端邀请：请粘贴对端属主给的整段一次性邀请（未过期）'])
    inviteInput.value = JSON.stringify({ v: 1, nonce: 'n'.repeat(43), fingerprint: 'b'.repeat(64), addresses: ['http://10.0.0.2:13080'], expires: Date.now() + 600_000 })
    inviteInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect([status.getAttribute('role'), status.textContent]).toEqual(['status', '已读取对端邀请（邀请码只留在内存里），选直连或经中继后提出'])
  })
})
