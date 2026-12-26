// @vitest-environment jsdom
/** The small panels beside the board and in the rail: the hints of peers' canvases, a member's source, the terminals that ask to pair. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createScopeHintsChip, type ScopeHintView } from '../src/scope-hints-chip.ts'
import { createMemberProvenancePicker } from '../src/member-provenance-picker.ts'
import { createPairingsBanner } from '../src/wb-pairings.ts'

afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks() })
const escape = (on: Element): void => { on.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) }

describe('the hints of peers\' canvases', () => {
  const hint = (canvases: string[]): ScopeHintView => ({
    peer: 'http://10.0.0.2:13080', peerCanvas: 'peer/canvas/team-a', remote: 'peer/12345678', name: 'FarSeat',
    local: [{ id: 's1', handle: 'dsh/aaaaaaaa', joined: true, canvases }],
  })
  const mount = (...hints: ScopeHintView[]) => {
    const plan = document.body.appendChild(document.createElement('section'))
    plan.id = 'dsh-plan'
    const chip = createScopeHintsChip({ addMember: async () => true, joinNetwork: async () => true, notice: () => undefined })
    plan.appendChild(chip.el)
    chip.update(hints)
    vi.spyOn(chip.el, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 22, 100, 28))
    const behind = vi.fn()
    document.addEventListener('keydown', behind, { once: true })
    chip.el.focus()
    chip.el.click()
    return { el: chip.el, menu: () => plan.querySelector<HTMLElement>('.p-hintmenu'), behind }
  }

  it('open under their button, with the first choice under the finger, and Escape gives the button back', () => {
    const { el, menu, behind } = mount(hint(['core']))
    expect(menu()!.style.top).toBe('56px')
    expect(el.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(menu()!.querySelector('[role="menuitem"]'))
    escape(document.activeElement!)
    expect([menu(), el.getAttribute('aria-expanded'), document.activeElement]).toEqual([null, 'false', el])
    expect(behind).not.toHaveBeenCalled()
  })

})

describe('a member whose source is not confirmed', () => {
  const mount = (confirm: () => Promise<{ ok: boolean; error?: string }>) => {
    const form = document.body.appendChild(createMemberProvenancePicker([{ replacement: 's1', label: 'Alpha — 本机' }], confirm))
    const parts = { pick: form.querySelector('select')!, button: form.querySelector('button')!, says: () => form.querySelector('[role="status"]')!.textContent, red: () => form.querySelector('[role="status"]')!.classList.contains('is-danger') }
    return { ...parts, submit: () => form.dispatchEvent(new Event('submit', { cancelable: true })) }
  }

  it('says what is missing when nothing was picked', () => {
    const confirm = vi.fn(async () => ({ ok: true }))
    const { pick, says, red, submit } = mount(confirm)
    submit()
    expect([says(), red()]).toEqual(['请先明确选择成员来源', true])
    expect(document.activeElement).toBe(pick)
    expect(confirm).not.toHaveBeenCalled()
  })

  it.each([
    ['refused', async () => ({ ok: false, error: '来源已变' }), '来源已变'],
    ['did not arrive', async () => { throw new Error('network down') }, '确认失败：Error: network down'],
  ])('can be confirmed again when the first word %s', async (_how, confirm, said) => {
    const asked = vi.fn<() => Promise<{ ok: boolean; error?: string }>>(async () => ({ ok: true })).mockImplementationOnce(confirm)
    const { pick, button, says, red, submit } = mount(asked)
    pick.value = '0'
    submit()
    expect([button.disabled, pick.disabled]).toEqual([true, true])
    await vi.waitFor(() => { expect([says(), red()]).toEqual([said, true]) })
    expect([button.disabled, pick.disabled]).toEqual([false, false])
    submit()
    await vi.waitFor(() => { expect([says(), red()]).toEqual(['来源已确认；等待状态刷新（暂停状态不变）', false]) })
  })
})

it('a terminal that asks to pair keeps its card over the polls, and the focus on it', async () => {
  let pairings = [{ id: 'p1', code: 'ABCD-2345', name: 'my-cli', days: 7, expiresAt: '2026-12-30T00:00:00Z', state: 'waiting' }]
  const banner = createPairingsBanner({ list: async () => ({ pairings }), act: async () => ({ status: 200, body: { ok: true } }) })
  document.body.append(banner.root)
  await banner.refresh()
  const allow = banner.root.querySelector('button')!
  allow.focus()
  await banner.refresh()
  expect(document.activeElement).toBe(allow)
  pairings = [{ ...pairings[0]!, id: 'p2', name: 'other-cli' }]
  await banner.refresh()
  expect(banner.root.textContent).toContain('other-cli')
  expect(banner.root.textContent).not.toContain('my-cli')
})
