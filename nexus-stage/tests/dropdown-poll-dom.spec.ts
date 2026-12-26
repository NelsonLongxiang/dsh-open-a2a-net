// @vitest-environment jsdom
/** #802 (owner report 2026-11-22): an open dropdown closed after a moment, because the 3-second poll rebuilt what held it. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWorkbench, type WorkbenchDeps, type StateBody } from '../src/workbench'

afterEach(() => { document.body.replaceChildren() })
const sessions = [{ id: 'session-11111111-aaaa', label: 'dev', name: '开发席', team: 'dsh/11111111', joined: true, live: true }]
const state: StateBody = { sessions, canvas: { teams: [{ name: '基础设施组', team: 'dsh/canvas/infra', members: [] }] } }
function bench(extra: Partial<WorkbenchDeps> = {}) {
  const v = createWorkbench({ now: () => 1700000000000, abandon: async () => true, copy: async () => true, canvasOp: vi.fn(async () => true), ...extra })
  document.body.appendChild(v.root)
  v.update(state)
  return v
}
/** Every node removed from under `root` while `fn` runs. */
function removals(root: Element, fn: () => void): Node[] {
  const out: Node[] = []
  const observer = new MutationObserver(rows => { for (const r of rows) out.push(...Array.from(r.removedNodes)) })
  observer.observe(root, { subtree: true, childList: true })
  fn(); for (const r of observer.takeRecords()) out.push(...Array.from(r.removedNodes)); observer.disconnect()
  return out
}

describe('#802: a poll does not close a dropdown the person has open', () => {
  it('the owner panel seat select keeps focus and stays mounted across polls; closing the panel still rebuilds', async () => {
    const v = bench({ ownerSettingsRead: async () => ({ ok: true, seatNames: {}, teamJoinAllowlist: [], teamScope: true, announce: true }), ownerSettingsWrite: async () => ({ ok: true }) })
    ;(v.root.querySelector('.wb-owner-btn') as HTMLButtonElement).click()
    await vi.waitFor(() => expect(v.root.querySelector('[aria-label="选择命名的本机会话"]')).not.toBeNull())
    const select = v.root.querySelector<HTMLSelectElement>('[aria-label="选择命名的本机会话"]')!
    select.focus()
    const body = v.root.querySelector('.wb-inspector-body')!
    const removed = removals(body, () => { v.update({ ...state }); v.update({ ...state }) })
    expect(removed.some(n => n.contains(select))).toBe(false)
    expect(document.activeElement).toBe(select)
    ;(v.root.querySelector('[aria-label="关闭主人设置"]') as HTMLButtonElement).click()
    expect(select.isConnected).toBe(false)
  })

  it('a typed seat name keeps its input focused across a poll', async () => {
    const v = bench({ ownerSettingsRead: async () => ({ ok: true, seatNames: {}, teamJoinAllowlist: [], teamScope: true, announce: true }), ownerSettingsWrite: async () => ({ ok: true }) })
    ;(v.root.querySelector('.wb-owner-btn') as HTMLButtonElement).click()
    await vi.waitFor(() => expect(v.root.querySelector('[aria-label="人工席位名"]')).not.toBeNull())
    const input = v.root.querySelector<HTMLInputElement>('[aria-label="人工席位名"]')!
    input.focus(); input.value = '开发'
    v.update({ ...state })
    expect(document.activeElement).toBe(input)
    expect(input.value).toBe('开发')
  })

  it('the dispatch target select is not rebuilt by an unchanged poll, nor while it is in use; it catches up after', () => {
    const v = bench()
    const target = v.root.querySelector<HTMLSelectElement>('.wb-draft select')!
    expect(Array.from(target.options).map(o => o.value)).toContain('dsh/canvas/infra')
    expect(removals(target, () => v.update({ ...state }))).toEqual([])
    const more: StateBody = { ...state, canvas: { teams: [...state.canvas!.teams, { name: '新组', team: 'dsh/canvas/new', members: [] }] } }
    target.focus()
    expect(removals(target, () => v.update(more))).toEqual([])
    expect(Array.from(target.options).map(o => o.value)).not.toContain('dsh/canvas/new')
    target.blur()
    v.update(more)
    expect(Array.from(target.options).map(o => o.value)).toContain('dsh/canvas/new')
  })
})

describe('the card under a poll', () => {
  const member = (id: string, more = {}) => ({ id, live: true, joined: true, ...more })
  const seat = (id: string, name: string, more = {}) => ({ id, label: name, name, team: `dsh/${id}`, joined: true, live: true, accepting: true, ...more })
  const two: StateBody = { sessions: [seat('a', '甲'), seat('b', '乙'), seat('c', '丙')], canvas: { revision: 1, teams: [{ name: '核对组', team: 'dsh/canvas/check', members: [member('a'), member('b')] }] } }
  const without: StateBody = { ...two, canvas: { revision: 2, teams: [{ name: '核对组', team: 'dsh/canvas/check', members: [member('b')] }] } }
  function open(extra: Partial<WorkbenchDeps> = {}, from = two) {
    const v = bench({ memberAccept: vi.fn(async () => ({ ok: true })), dispatchQuick: vi.fn(async () => ({ ok: true })), ...extra })
    v.update(from)
    const pick = (): void => { [...v.root.querySelectorAll<HTMLElement>('#wb-panel-directory .wb-item-label')].find(e => e.textContent!.includes('核对组'))!.click() }
    pick()
    const card = v.root.querySelector<HTMLElement>('.wb-inspector-body')!
    const row = (name: string) => [...card.querySelectorAll<HTMLElement>('.wb-member-row')].find(r => r.textContent!.includes(name))!
    const button = (within: Element, words: string) => [...within.querySelectorAll('button')].find(b => b.textContent!.includes(words))!
    return { v, card, row, button, pick }
  }
  const said = (row: Element) => row.nextElementSibling?.classList.contains('wb-member-result') === true ? row.nextElementSibling.textContent : undefined

  it('takes nothing out that stays: a button keeps the focus while another member leaves, and what reads differently is written in its place', () => {
    const { v, card, row, button } = open(), last = row('乙'), remove = button(last, '移除')
    remove.focus()
    expect(removals(card, () => { v.update({ ...two }) })).toEqual([])
    const gone = removals(card, () => { v.update({ ...without, sessions: [seat('a', '甲'), seat('b', '乙二', { accepting: false }), seat('c', '丙')] }) })
    expect(gone.some(n => n.contains(last) || n.contains(remove))).toBe(false)
    expect([row('乙二'), document.activeElement, card.querySelectorAll('.wb-member-row').length]).toEqual([last, remove, 1])
    expect([button(last, '接单').textContent, button(last, '接单').getAttribute('aria-pressed'), card.textContent!.includes('成员 · 1')]).toEqual(['接单关闭', 'false', true])
    // The one who left can be added again.
    expect([...card.querySelector('select')!.options].map(o => o.value)).toEqual(expect.arrayContaining(['a', 'c']))
    v.update({ ...without, sessions: [seat('b', '乙', { accepting: undefined })] })
    expect(button(last, '接单')).toBeUndefined()
  })

  it('the row that has the focus leaves: the keys go on from the head of the card, and nothing else takes the focus', () => {
    const { v, row, button } = open()
    v.update({ ...two }); expect(document.activeElement).not.toBe(v.root.querySelector('[aria-label="关闭详情"]'))
    button(row('甲'), '移除').focus(); v.update(without)
    expect(document.activeElement).toBe(v.root.querySelector('[aria-label="关闭详情"]'))
  })

  it.each([
    ['移除', 'canvasOp', '甲'], ['接单', 'memberAccept', '甲'],
  ] as const)('%s: one request for one press; a refusal stands under its row over the polls, until the next press', async (words, dep, name) => {
    let answer!: (r: { ok: boolean; error?: string }) => void
    const act = vi.fn(() => new Promise<{ ok: boolean; error?: string }>(done => { answer = done }))
    const { v, card, row, button } = open({ [dep]: act }), press = button(row(name), words)
    const reads = words === '接单' ? '接单开启' : words
    press.focus(); press.click(); expect(press.textContent).toBe(reads) // it turns when it is taken
    press.click()
    expect([act.mock.calls.length, press.getAttribute('aria-busy'), document.activeElement]).toEqual([1, 'true', press])
    answer({ ok: false, error: '宿主正忙' })
    await vi.waitFor(() => expect(said(row(name))).toBe('没有成功：宿主正忙'))
    v.update({ ...two }); v.update({ ...two, sessions: [...two.sessions!, seat('d', '丁')] })
    expect([said(row(name)), card.querySelectorAll('[role=alert]').length, press.hasAttribute('aria-busy'), press.textContent]).toEqual(['没有成功：宿主正忙', 1, false, reads])
    press.click()
    expect([said(row(name)), act.mock.calls.length]).toEqual([undefined, 2])
    answer({ ok: false }); await vi.waitFor(() => expect(said(row(name))).toBe('没有成功：宿主没有确认，请稍后再试'))
    act.mockRejectedValueOnce(new Error('断网')); press.click(); await vi.waitFor(() => expect(said(row(name))).toBe('没有成功：Error: 断网'))
    press.click(); answer({ ok: true })
    await vi.waitFor(() => expect(press.hasAttribute('aria-busy')).toBe(false))
    expect(said(row(name))).toBeUndefined()
    if (words === '接单') expect([press.textContent, press.getAttribute('aria-pressed')]).toEqual(['接单关闭', 'false'])
  })

  it('what one row was refused is its own: an answer for another row, for one that left or for another team changes nothing of it', async () => {
    const answers: Array<(r: { ok: boolean; error?: string }) => void> = [], other = { name: '投放组', team: 'dsh/canvas/ads', members: [member('c')] }
    const ask = vi.fn(() => new Promise<{ ok: boolean; error?: string }>(done => { answers.push(done) })), refuse = async (at: number, error: string) => { answers[at]!({ ok: false, error }); await new Promise(done => setTimeout(done)) }
    const teams: StateBody = { ...two, canvas: { ...two.canvas!, teams: [...two.canvas!.teams!, other] } }, left: StateBody = { ...teams, canvas: { ...teams.canvas!, teams: [without.canvas!.teams![0]!, other] } }
    const { v, card, row, button } = open({ canvasOp: ask, memberAccept: ask }, teams), first = row('甲'), second = row('乙'), all = () => [...card.querySelectorAll('[role=alert]')].map(e => e.textContent)
    button(first, '移除').click(); button(second, '移除').click()
    await refuse(1, '乙还有活'); await refuse(0, '甲还有活'); v.update({ ...teams })
    expect([said(first), said(second), all().length]).toEqual(['没有成功：甲还有活', '没有成功：乙还有活', 2])
    button(first, '移除').click(); v.update(left); await refuse(2, '晚了'); v.update({ ...left })
    expect(all()).toEqual(['没有成功：乙还有活'])
    v.update({ ...teams }); expect(all()).toEqual(['没有成功：乙还有活']) // back again: nothing from before
    // The button goes while the host is asked: its row says it.
    button(row('甲'), '接单').click(); v.update({ ...teams, sessions: [seat('a', '甲', { accepting: undefined }), seat('b', '乙'), seat('c', '丙')] }); await refuse(3, '席位不在本机')
    expect([button(row('甲'), '接单'), said(row('甲'))]).toEqual([undefined, '没有成功：席位不在本机'])
    // Another team's card is open by then.
    button(row('乙'), '移除').click(); [...v.root.querySelectorAll<HTMLElement>('#wb-panel-directory .wb-item-label')].find(e => e.textContent!.includes('投放组'))!.click()
    button(row('丙'), '移除').click(); await refuse(5, '丙还有活'); await refuse(4, '晚了'); v.update({ ...teams })
    expect(all()).toEqual(['没有成功：丙还有活'])
  })

  it('the list of who can be added waits while it is in use, then follows, and keeps what was picked', () => {
    const { v, card } = open(), pick = card.querySelector('select')!, ids = () => [...pick.options].map(o => o.value)
    pick.focus(); pick.value = 'c'
    const more: StateBody = { ...two, sessions: [...two.sessions!, seat('d', '丁')] }
    expect(removals(pick, () => { v.update(more) })).toEqual([])
    expect(ids()).not.toContain('d')
    pick.blur(); v.update(more)
    expect([ids().includes('d'), pick.value]).toEqual([true, 'c'])
  })

  it('a place kept for a member is asked about with what the last poll showed, and leaves with it', async () => {
    const regulateSuspended = vi.fn(async () => ({ ok: true }))
    const kept = (revision: number, records: unknown[] | undefined): StateBody => ({ ...two, canvas: { ...two.canvas!, revision, retainedMembers: records === undefined ? [] : [{ team: '核对组', member: 'far/1', suspended: true, records }] } })
    const { v, row, button } = open({ regulateSuspended }, kept(3, ['old'])), restore = button(row('far/1'), '显式恢复')
    v.update(kept(4, ['new'])); restore.click()
    await vi.waitFor(() => expect(regulateSuspended).toHaveBeenCalledWith('restore-suspended', '核对组', 'far/1', 4, ['new']))
    v.update(kept(5, undefined)); expect(restore.isConnected).toBe(false)
    const unknown = kept(6, ['new']); delete unknown.canvas!.revision
    expect(open({ regulateSuspended }, unknown).row('far/1').querySelector('button')).toBeNull() // without it the host could not tell what was meant
  })

  it('opened anew, the card starts anew: its quick dispatch is the one that gets the answers', () => {
    const { v, card, pick } = open(), before = card.querySelector('.wb-dispatch-form')!
    const at = new Date(1700000000000).toISOString(), last = { at, from: 'dsh/b', disposition: 'result', outcome: 'completed', summary: '看过了', settled: true }
    pick(); v.update({ ...two, sent: [{ taskId: 'direct-1', address: 'dsh/canvas/check', brief: '看一下', at, ended: true, last }] } as StateBody)
    expect([card.contains(before), card.querySelector('.wb-chat-sent')!.textContent!.includes('看过了')]).toEqual([false, true])
  })

  it.each([['teamScope', '全舰队'], ['announce', '签名卡']] as const)('the switch %s: a refusal is said under it; when it is taken the switch turns where it is, with the focus', async (name, words) => {
    const now = { teamScope: true, announce: true }, answers = [{ ok: false, error: '磁盘已满' }, { ok: true }]
    const ownerSettingsWrite = vi.fn(async (change: object) => { const a = answers.shift()!; if (a.ok) Object.assign(now, change); return a })
    const v = bench({ ownerSettingsRead: async () => ({ ok: true, seatNames: {}, ...now }), ownerSettingsWrite })
    v.root.querySelector<HTMLButtonElement>('.wb-owner-btn')!.click()
    const find = () => [...v.root.querySelectorAll<HTMLButtonElement>('.wb-member-row > button')].find(b => b.textContent!.includes(words))
    await vi.waitFor(() => expect(find()).toBeDefined())
    const press = find()!; press.focus(); press.click()
    await vi.waitFor(() => expect(said(press.parentElement!)).toBe('没有成功：磁盘已满'))
    v.update({ ...state }); expect([said(press.parentElement!), press.textContent!.startsWith('已开')]).toEqual(['没有成功：磁盘已满', true])
    press.click()
    await vi.waitFor(() => expect(press.textContent).toMatch(/^已关/))
    expect([ownerSettingsWrite.mock.calls, document.activeElement, said(press.parentElement!)]).toEqual([[[{ [name]: false }], [{ [name]: false }]], press, undefined])
  })
})
