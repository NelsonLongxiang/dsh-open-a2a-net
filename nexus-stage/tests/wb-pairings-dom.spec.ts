// @vitest-environment jsdom
/** #933: who may act for the owner here: a pairing waits only as long as the host says so; text stays text; what is pressed goes to the host. */
import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { createPairingsBanner, MAY, pairingLink, pairingOf } from '../src/wb-pairings.ts'

const XSS = '<img src=x onerror="window.__pwned=1">'
const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve() }
const button = (root: Element, text: string): HTMLButtonElement => Array.from(root.querySelectorAll('button')).find(b => (b.textContent ?? '') === text)!
const row = (over: Record<string, unknown> = {}) => ({ id: 'pair-1', code: 'ABCD-EFGH', name: `laptop${XSS}`, days: 7, at: '2026-11-26T00:00:00Z', expiresAt: '2026-11-26T00:10:00Z', state: 'waiting', ...over })

/** How the one above is named in what is said of it. */
const WHICH = `「laptop${XSS}」（短码 ABCD-EFGH）`

function mount(rows: () => unknown[], act = vi.fn(async (_b: Record<string, unknown>) => ({ status: 200, body: { ok: true } as Record<string, unknown> }))) {
  const list = vi.fn(async () => ({ delegates: [], pairings: rows() }))
  const banner = createPairingsBanner({ list, act })
  document.body.replaceChildren(banner.root)
  return { banner, list, act }
}

describe('#933 pairing banner', () => {
  it('is hidden while nothing waits, and shows a waiting pairing with its code; names stay text', async () => {
    let rows: unknown[] = []
    const { banner } = mount(() => rows)
    await banner.refresh(); await flush()
    expect(banner.root.hidden).toBe(true)
    rows = [row()]
    await banner.refresh(); await flush()
    expect(banner.root.hidden).toBe(false)
    expect(banner.root.textContent).toContain('ABCD-EFGH')
    expect(banner.root.querySelector('img')).toBeNull()
    expect(banner.root.textContent).toContain(XSS)
    expect(banner.waiting()).toBe(1)
  })
  it('allow and deny send the pairing id to the host and say what happened', async () => {
    let rows: unknown[] = [row()]
    const { banner, act } = mount(() => rows)
    await banner.refresh(); await flush()
    button(banner.root, '允许').click(); rows = []
    await flush(); await flush()
    expect(act).toHaveBeenCalledWith({ action: 'pair-approve', id: 'pair-1' })
    expect(banner.root.textContent).toContain('已允许')
    expect(banner.root.querySelector('.is-danger')).toBeNull()
    rows = [row({ id: 'pair-2' })]
    await banner.refresh(); await flush()
    button(banner.root, '拒绝').click(); rows = []
    await flush(); await flush()
    expect(act).toHaveBeenLastCalledWith({ action: 'pair-deny', id: 'pair-2' })
  })
  it('a refusal by the host (no owner login) is said, not hidden', async () => {
    const act = vi.fn(async () => ({ status: 401, body: { ok: false, error: 'owner proof' } as Record<string, unknown> }))
    const { banner } = mount(() => [row()], act)
    await banner.refresh(); await flush()
    button(banner.root, '允许').click()
    await flush(); await flush()
    expect(banner.root.querySelector('.is-danger')!.textContent).toContain('需要你在这台节点的浏览器里登录')
  })
  it('odd rows from the host are not shown: a bad code, a missing id, a time that is none', () => {
    expect(pairingOf(row({ code: '<b>XX</b>' }))).toBeUndefined()
    expect(pairingOf(row({ id: '' }))).toBeUndefined()
    expect(pairingOf(row({ expiresAt: 'soon' }))).toBeUndefined()
    expect(pairingOf(row())).toMatchObject({ id: 'pair-1', code: 'ABCD-EFGH' })
  })
})

describe('the pairing an address leads to', () => {
  const GONE = '没有这个配对请求了：已经点过，或者过了 10 分钟。还要的话，在那边重新发起一次。'
  const other = row({ id: 'pair-2', code: 'JKLM-NPQR', name: 'reporter' })
  /** The page, with whether the host takes the browser for its owner; `answers` is false while the host does not. */
  function page(rows: unknown[], owner?: boolean) {
    const host = { rows, owner, answers: true }, signIn = vi.fn()
    const banner = createPairingsBanner({ list: async () => { if (!host.answers) throw new Error('503'); return { delegates: [], pairings: host.rows, ...(host.owner === undefined ? {} : { owner: host.owner }) } }, act: vi.fn(), signIn })
    document.body.replaceChildren(banner.root)
    const at = () => document.activeElement?.textContent ?? ''
    return { host, banner, signIn, at, login: () => banner.root.querySelector<HTMLElement>('.wb-sa-pairing-actions:not(.wb-sa-pairing *)')! }
  }

  it('is taken from the address, whether or not a login has just sent the browser here', () => {
    expect([pairingLink('?pairing=pair-1'), pairingLink('?tab=team&pairing=pair_0123456789abcdef&back=1')]).toEqual([{ id: 'pair-1', back: false }, { id: 'pair_0123456789abcdef', back: true }])
    for (const none of ['', '?pairing=', '?pairing=a%2Fb', `?pairing=${'a'.repeat(65)}`, '?back=1', '?card=pair-1']) expect(pairingLink(none), none).toBeUndefined()
  })
  it('is brought into sight and marked, with the focus on it and not on 「允许」, once', async () => {
    const seen: Array<string | undefined> = []
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) { seen.push(this.dataset.row) }
    onTestFinished(() => { delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView })
    const { banner, at } = page([row(), other])
    banner.focus('pair-2'); await flush()
    const marked = () => Array.from(banner.root.querySelectorAll<HTMLElement>('.is-led-to')).map(each => each.dataset.row)
    expect([marked(), seen, document.activeElement?.tagName]).toEqual([['pair-2'], ['pair-2'], 'DIV']); expect(at()).toContain('JKLM-NPQR')
    button(banner.root, '拒绝').focus()
    await banner.refresh(); await flush()
    expect([marked(), seen, at()]).toEqual([['pair-2'], ['pair-2'], '拒绝'])
  })
  it('is not called gone by a read that began before', async () => {
    const answers: Array<(rows: unknown[]) => void> = []
    const banner = createPairingsBanner({ list: () => new Promise(resolve => { answers.push(rows => { resolve({ delegates: [], pairings: rows }) }) }), act: vi.fn(), signIn: vi.fn() })
    document.body.replaceChildren(banner.root)
    void banner.refresh(); banner.focus('pair-1')
    answers[0]!([other]); await flush()
    expect(banner.root.textContent).not.toContain(GONE)
    answers[1]!([row(), other]); await flush()
    expect(document.activeElement).toBe(banner.root.querySelector('.is-led-to')); expect(document.activeElement!.textContent).toContain('ABCD-EFGH')
    expect(banner.root.textContent).not.toContain(GONE)
  })
  it('keeps the focus on itself, not on 「允许」, when its row is made anew', async () => {
    const { host, banner } = page([row(), other])
    banner.focus('pair-2'); await flush()
    const was = document.activeElement
    host.rows = [row(), { ...other, name: 'reporter two' }]
    await banner.refresh(); await flush()
    expect(document.activeElement).not.toBe(was); expect(document.activeElement).toBe(banner.root.querySelector('.is-led-to')); expect(document.activeElement!.textContent).toContain('reporter two')
  })
  it('says so when it does not wait any more, and waits itself for a host that does not answer', async () => {
    const { host, banner, at } = page([other])
    host.answers = false
    banner.focus('pair-1'); await flush()
    expect(banner.root.textContent).not.toContain(GONE)
    host.answers = true
    await banner.refresh(); await flush()
    expect(at()).toBe(GONE); expect(button(banner.root, '允许')).toBeDefined()
  })
  it('a browser that is not signed in is told before a press, and sent to the login and back to that row', async () => {
    const { host, banner, signIn, login } = page([row(), other], false)
    await banner.refresh(); await flush()
    expect(login().hidden).toBe(false); expect(login().textContent).toContain('这个浏览器还没登录这台节点，登录后才能点「允许」。')
    button(banner.root, '去登录').click()
    banner.focus('pair-2'); await flush()
    button(banner.root, '去登录').click()
    expect(signIn.mock.calls).toEqual([['pair-1'], ['pair-2']])
    for (const [owner, rows] of [[true, [row()]], [undefined, [row()]], [false, []]] as const) {
      host.owner = owner; host.rows = [...rows]
      await banner.refresh(); await flush()
      expect(login().hidden, String(owner)).toBe(true)
    }
  })
})

describe('what a program may do, and taking that back', () => {
  beforeEach(() => { vi.setSystemTime(new Date(2026, 11, 25, 12)); return () => { vi.useRealTimers() } })
  const given = (id: string, over: Record<string, unknown> = {}) => ({ id: `${id}-0000-4000-8000-000000000000`, name: `program ${id}`, createdAt: new Date(2026, 11, 1, 9).toISOString(), expiresAt: new Date(2027, 0, 9, 9).toISOString(), revokedAt: null, scope: ['session.list'], ...over })
  /** The page beside a host that keeps these delegates; \`answers\` is what it says to a press, else it does what it is asked. */
  function beside(delegates: Array<ReturnType<typeof given>>, answers?: () => Promise<{ status: number; body: Record<string, unknown> }>) {
    const host = { delegates, pairings: [] as unknown[] }, act = vi.fn(async (asked: Record<string, unknown>) => {
      if (answers !== undefined) return answers()
      host.delegates = host.delegates.map(d => d.id === asked.id ? { ...d, revokedAt: new Date().toISOString() } : d); return { status: 200, body: { ok: true } }
    })
    const list = vi.fn(async (): Promise<Record<string, unknown>> => structuredClone(host)), onChange = vi.fn(), banner = createPairingsBanner({ list, act, onChange }); document.body.replaceChildren(banner.root); banner.root.querySelector('details')!.open = true
    const at = (id: string): HTMLElement => Array.from(banner.root.querySelectorAll<HTMLElement>('[data-row]')).find(each => each.dataset.row!.startsWith(id))!
    const shows = (id: string): string[] => Array.from(at(id).children, each => each.textContent!), buttons = (id: string): string[] => Array.from(at(id).querySelectorAll('button'), each => each.textContent!)
    return { host, act, list, onChange, banner, at, shows, buttons, press: (id: string, text: string, detail = 1) => { const found = button(at(id), text); found.focus(); found.dispatchEvent(new MouseEvent('click', { bubbles: true, detail })) }, focused: () => document.activeElement?.textContent }
  }

  it('shows only what there is: nothing, a pairing, what came of it, those that were allowed', async () => {
    const h = beside([]), [head, hint, , , allowed] = Array.from(h.banner.root.children) as HTMLElement[]
    const shown = async (): Promise<unknown[]> => { await h.banner.refresh(); return [h.banner.waiting(), ...[h.banner.root, head!, hint!, allowed!].map(part => !part.hidden)] }
    expect(await shown()).toEqual([0, false, false, false, false])
    // Allowed by now, and not collected yet: the owner is asked nothing.
    h.host.pairings = [row({ state: 'approved' })]; expect(await shown()).toEqual([0, false, false, false, false])
    h.host.pairings = [row()]; expect(await shown()).toEqual([1, true, true, true, false])
    h.press('pair-1', '拒绝'); h.host.pairings = []; await flush(); await flush(); expect(await shown()).toEqual([0, true, true, true, false]); expect(h.at('pair-1').textContent).toBe(`已拒绝${WHICH}。`)
    const other = beside([given('aaaa1111')]); await other.banner.refresh(); expect(Array.from(other.banner.root.children, part => (part as HTMLElement).hidden)).toEqual([true, true, true, false, false]); expect(other.banner.root.hidden).toBe(false)
  })

  it('reads once for all who ask at the same time', async () => {
    const h = beside([given('aaaa1111')]); await Promise.all([h.banner.refresh(), h.banner.refresh()]); expect(h.list).toHaveBeenCalledTimes(1); await h.banner.refresh(); expect(h.list).toHaveBeenCalledTimes(2)
  })

  it('says every action in words, before it is allowed and after', async () => {
    const actions = [.../const ACTIONS = \[(.*?)\] as const/s.exec(readFileSync('../src/superagent/host/owner-delegate-scope.ts', 'utf8'))![1]!.matchAll(/'([^']+)'/g)].map(([, action]) => action!)
    expect(actions.length).toBeGreaterThan(15); expect(actions.filter(action => !(action in MAY))).toEqual([]); expect(new Set(Object.values(MAY)).size).toBe(Object.keys(MAY).length)
    const h = beside([given('aaaa1111', { scope: ['session.list', 'session.owner-voice', 'later.on'] }), given('bbbb2222', { scope: ['session.owner-voice'] }), given('cccc3333', { scope: [] }), given('dddd4444', { scope: undefined }), given('eeee5555', { createdAt: undefined }), given('ffff6666', { createdAt: 'then', expiresAt: undefined }), given('abab7777', { scope: ['session.prompt', 'session.owner-voice'] }), given('caca8888', { scope: ['session.prompt'] })])
    h.host.pairings = [row({ scope: ['session.read', 'session.owner-voice'], expiresAt: new Date(2026, 11, 25, 12, 9).toISOString() }), row({ id: 'pair-2', scope: undefined }), row({ id: 'pair-3', scope: ['session.owner-voice', 'session.prompt', 'session.stop'] })]; await h.banner.refresh()
    expect(h.shows('pair-1').slice(2, 5)).toEqual(['有效 7 天的凭据 · 请求在 12:09 前有效', '它发的话、它答的提问，都算你本人的', '它要能：看会话的记录，和它能用的提示词模板']); expect(h.shows('pair-2')[3]).toBe('它要能：没有限定，大多数事都能替你做；这台设了控制密钥的话，它还要带上密钥')
    expect(h.shows('aaaa1111')).toEqual(['program aaaa1111 aaaa1111', '签发 2026-12-01 · 到期 2027-01-09', '它发的话、它答的提问，都算你本人的', '能：看会话名单 · later.on', '吊销'])
    expect(h.shows('bbbb2222').slice(2, -1)).toEqual(['它发的话、它答的提问，都算你本人的']); expect(h.shows('cccc3333').slice(2, -1)).toEqual(['能：什么也不能做']); expect(h.shows('dddd4444')[2]).toMatch(/^能：没有限定/)
    expect(h.shows('eeee5555')).toEqual(['program eeee5555 eeee5555', '到期 2027-01-09', '能：看会话名单', '吊销']); expect(h.shows('ffff6666')).toEqual(['program ffff6666 ffff6666', '能：看会话名单', '吊销'])
    for (const id of ['pair-1', 'aaaa1111']) expect(h.at(id).querySelector('.wb-sa-own-voice')!.textContent, id).toBe('它发的话、它答的提问，都算你本人的')
    expect(h.shows('caca8888').slice(2, -1)).toEqual(['能：给会话发话，算代办的，不算你本人说的'])
    // It may speak both ways: neither of the two lines says that the other is not so.
    expect(h.shows('pair-3').slice(3, 5)).toEqual(['它发的话、它答的提问，都算你本人的', '它要能：也能以代办的名义发话 · 停下会话正在做的这一轮']); expect(h.shows('abab7777').slice(2, -1)).toEqual(['它发的话、它答的提问，都算你本人的', '能：也能以代办的名义发话'])
    h.host.pairings = [row({ id: 'pair-4', scope: ['session.list', 'session.owner-deputy'] })]; await h.banner.refresh()
    expect(h.shows('pair-4')[3]).toBe('它要能：看会话名单 · 能替你向会话发话，话前面写明是谁代发的；也能暂停、恢复目标')
    h.host.pairings = [row({ id: 'pair-5', scope: ['desk.ask:warehouse'] })]; await h.banner.refresh()
    expect(h.shows('pair-5')[3]).toBe('它要能：替同事问接待台「warehouse」，只看同事发来的那一页和使用说明')
  })

  it('counts those in force, and has the others after them without a button', async () => {
    const h = beside([given('aaaa1111', { revokedAt: new Date().toISOString() }), given('bbbb2222', { expiresAt: new Date(2026, 11, 25, 11).toISOString() }), given('cccc3333'), given('dddd4444', { scope: ['session.list', 7] })]); await h.banner.refresh()
    expect(Array.from(h.banner.root.querySelectorAll<HTMLElement>('[data-row]'), each => each.dataset.row!.slice(0, 8))).toEqual(['cccc3333', 'aaaa1111', 'bbbb2222']); expect(h.banner.root.querySelector('summary')!.textContent).toBe('已签发的属主委托（1 个有效）')
    expect(h.shows('aaaa1111')).toEqual(['program aaaa1111 aaaa1111 · 已吊销', '签发 2026-12-01 · 到期 2027-01-09']); expect(h.shows('bbbb2222')[0]).toBe('program bbbb2222 bbbb2222 · 已过期'); expect(h.at('aaaa1111').querySelector('code')!.title).toBe(given('aaaa1111').id)
    const end = new Date(2027, 0, 9, 9).getTime(), at = async (ms: number): Promise<string> => { vi.setSystemTime(ms); await h.banner.refresh(); return h.shows('cccc3333')[0]! }
    expect(await at(end - 1)).toBe('program cccc3333 cccc3333'); expect(await at(end)).toBe('program cccc3333 cccc3333 · 已过期')
  })

  it('says of one without an end that it has none, and never lists it as over', async () => {
    const h = beside([given('aaaa1111', { expiresAt: null })]); vi.setSystemTime(new Date(2099, 0, 1)); await h.banner.refresh()
    expect(h.shows('aaaa1111')).toEqual(['program aaaa1111 aaaa1111', '签发 2026-12-01 · 不会到期', '能：看会话名单', '吊销'])
  })

  it('is asked once more before it is taken back; what the host then lists is what is shown', async () => {
    const h = beside([given('aaaa1111'), given('bbbb2222')]); await h.banner.refresh()
    h.press('aaaa1111', '吊销'); expect([h.buttons('aaaa1111'), h.buttons('bbbb2222'), h.focused()]).toEqual([['取消', '确认吊销'], ['吊销'], '取消']); expect(h.shows('aaaa1111')).toContain('吊销后，用它的程序马上不能再用；还要用就得重新配对。')
    // A double click: its second press lands on whatever stands there by then.
    for (const text of ['确认吊销', '取消']) h.press('aaaa1111', text, 2); await flush(); expect(h.act).not.toHaveBeenCalled(); expect(h.buttons('aaaa1111')).toEqual(['取消', '确认吊销'])
    h.press('aaaa1111', '取消'); expect([h.buttons('aaaa1111'), h.focused()]).toEqual([['吊销'], '吊销']); h.press('aaaa1111', '吊销', 2); expect(h.buttons('aaaa1111')).toEqual(['吊销'])
    h.press('aaaa1111', '吊销'); h.press('bbbb2222', '吊销'); expect([h.buttons('aaaa1111'), h.buttons('bbbb2222')]).toEqual([['吊销'], ['取消', '确认吊销']])
    h.press('bbbb2222', '确认吊销'); h.press('bbbb2222', '确认吊销'); expect(button(h.at('bbbb2222'), '确认吊销').getAttribute('aria-busy')).toBe('true'); await flush(); await flush()
    expect(h.act.mock.calls).toEqual([[{ action: 'revoke', id: given('bbbb2222').id }]]); expect([h.shows('bbbb2222')[0], h.buttons('bbbb2222'), h.focused()]).toEqual(['program bbbb2222 bbbb2222 · 已吊销', [], '已签发的属主委托（1 个有效）'])
  })

  it('says why it was not taken back, and stays where it was', async () => {
    const answers = vi.fn(async () => ({ status: 403, body: { ok: false, error: 'owner proof' } as Record<string, unknown> })), h = beside([given('aaaa1111')], answers); await h.banner.refresh()
    h.press('aaaa1111', '吊销'); h.press('aaaa1111', '确认吊销'); await flush(); await flush()
    expect([h.shows('aaaa1111').at(-1), h.buttons('aaaa1111'), h.focused()]).toEqual(['没能吊销：需要你在这台节点的浏览器里登录后再试', ['取消', '确认吊销'], '确认吊销']); expect(button(h.at('aaaa1111'), '确认吊销').getAttribute('aria-busy')).toBe('false')
    answers.mockRejectedValueOnce(new Error('no way there')); h.press('aaaa1111', '确认吊销'); await flush(); await flush(); expect(h.shows('aaaa1111').at(-1)).toBe('没等到答复，不知道有没有吊销：no way there')
    // It says that it did, and lists it as before: nothing here says that it is gone.
    answers.mockResolvedValueOnce({ status: 200, body: { ok: true } }); h.press('aaaa1111', '确认吊销'); await flush(); await flush(); expect([h.shows('aaaa1111')[0], h.shows('aaaa1111').at(-1)]).toEqual(['program aaaa1111 aaaa1111', '吊销'])
  })

  it('has the head of the pairings above what came of one, not for what came of taking a delegate back', async () => {
    const answers = vi.fn(async () => ({ status: 401, body: { ok: false } as Record<string, unknown> })), h = beside([given('aaaa1111')], answers), [head, hint] = Array.from(h.banner.root.children) as HTMLElement[]; await h.banner.refresh()
    const take = async (): Promise<unknown[]> => { h.press('aaaa1111', '吊销'); h.press('aaaa1111', '确认吊销'); await flush(); await flush(); return [h.shows('aaaa1111').at(-1), head!.hidden, hint!.hidden, h.banner.root.hidden] }
    expect(await take()).toEqual(['没能吊销：需要你在这台节点的浏览器里登录后再试', true, true, false])
    // Whoever gives up is not told any more why it was not done.
    h.press('aaaa1111', '取消'); expect(h.shows('aaaa1111').at(-1)).toBe('吊销')
    // Somebody else took it back first.
    answers.mockImplementationOnce(async () => { h.host.delegates = [given('aaaa1111', { revokedAt: new Date().toISOString() })]; return { status: 200, body: { ok: false, error: 'there is no live delegate with that id' } } })
    expect(await take()).toEqual(['签发 2026-12-01 · 到期 2027-01-09', true, true, false]); expect(h.shows('aaaa1111')[0]).toContain('已吊销')
  })

  it('says of a pairing that is gone what it was, and that nobody knows when no answer came', async () => {
    const answers = vi.fn(async (): Promise<{ status: number; body: Record<string, unknown> }> => { h.host.pairings = [row({ state: 'approved' })]; throw new Error('Failed to fetch') }), h = beside([], answers); h.host.pairings = [row()]; await h.banner.refresh()
    h.press('pair-1', '允许'); await flush(); await flush(); expect([h.at('pair-1').textContent, h.at('pair-1').className, h.banner.waiting()]).toEqual([`没等到答复，不知道有没有允许${WHICH}：Failed to fetch`, 'wb-sa-hint is-danger', 0])
    answers.mockImplementationOnce(async () => { h.host.pairings = []; return { status: 200, body: { ok: false, error: 'there is no pending pairing with that id' } } }); h.host.pairings = [row({ id: 'pair-2' })]; await h.banner.refresh()
    h.press('pair-2', '拒绝'); await flush(); await flush(); expect(h.at('pair-2').textContent).toBe(`没能拒绝${WHICH}：there is no pending pairing with that id`)
  })

  it('cannot be given up once it is under way; what is asked about another one stands when it is done', async () => {
    let go = (): void => {}; const h = beside([given('aaaa1111'), given('bbbb2222')], async () => { await new Promise<void>(open => { go = open }); h.host.delegates = [given('aaaa1111', { revokedAt: new Date().toISOString() }), given('bbbb2222')]; return { status: 200, body: { ok: true } } }); await h.banner.refresh()
    h.press('aaaa1111', '吊销'); h.press('aaaa1111', '确认吊销'); h.press('aaaa1111', '取消'); expect(h.buttons('aaaa1111')).toEqual(['取消', '确认吊销'])
    h.press('bbbb2222', '吊销'); go(); await flush(); await flush(); expect([h.shows('aaaa1111')[0], h.buttons('bbbb2222')]).toEqual(['program aaaa1111 aaaa1111 · 已吊销', ['取消', '确认吊销']])
  })

  it('shows what it showed when the host cannot be asked', async () => {
    const h = beside([given('aaaa1111')]); h.host.pairings = [row()]; await h.banner.refresh(); const shown = h.banner.root.innerHTML
    h.list.mockRejectedValueOnce(new Error('away')); await h.banner.refresh(); expect(h.banner.root.innerHTML).toBe(shown); expect(h.banner.waiting()).toBe(1)
  })

  it('brings into sight what it asks and why it was not done, and moves nothing else', async () => {
    const seen: unknown[] = []; Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value(this: HTMLElement, how: unknown) { seen.push([this.lastElementChild!.textContent, how]) } }); onTestFinished(() => { delete (Element.prototype as Partial<Element>).scrollIntoView })
    const answers = vi.fn(async () => ({ status: 500, body: { ok: false, error: 'disk full' } as Record<string, unknown> })), h = beside([given('aaaa1111')], answers), near = { block: 'nearest' }; await h.banner.refresh()
    h.press('aaaa1111', '吊销'); expect(seen).toEqual([['取消确认吊销', near]]); h.press('aaaa1111', '确认吊销'); await flush(); await flush(); expect(seen).toEqual([['取消确认吊销', near], ['没能吊销：disk full', near]])
    answers.mockResolvedValueOnce({ status: 200, body: { ok: true } }); h.press('aaaa1111', '确认吊销'); await flush(); await flush(); await h.banner.refresh(); expect(answers).toHaveBeenCalledTimes(2); expect(seen).toHaveLength(2)
  })

  it('does not take what was read before the press for what came of it', async () => {
    const h = beside([given('aaaa1111')]); await h.banner.refresh(); let come = (_: Record<string, unknown>): void => {}
    h.list.mockImplementationOnce(() => new Promise(resolve => { come = resolve })); const before = structuredClone(h.host); void h.banner.refresh()
    h.press('aaaa1111', '吊销'); h.press('aaaa1111', '确认吊销'); await flush(); expect(h.act).toHaveBeenCalledTimes(1); expect(h.buttons('aaaa1111')).toEqual(['取消', '确认吊销'])
    come(before); await flush(); await flush(); expect(h.shows('aaaa1111')[0]).toContain('已吊销')
  })

  it('leaves in the page what says the same as before, whatever changes around it', async () => {
    const h = beside([given('aaaa1111'), given('bbbb2222'), given('cccc3333')]); h.host.pairings = [row()]; await h.banner.refresh(); h.press('bbbb2222', '吊销')
    const stays = h.at('bbbb2222'), sure = button(stays, '确认吊销'), moved: string[] = [], seen = new MutationObserver(records => { for (const { removedNodes } of records) for (const node of Array.from(removedNodes)) moved.push((node as HTMLElement).dataset?.row?.slice(0, 8) ?? 'a part') }); sure.focus()
    seen.observe(h.banner.root, { childList: true, subtree: true }); h.onChange.mockClear(); await h.banner.refresh(); await flush(); expect(moved.filter(what => what !== 'a part')).toEqual([])
    h.host.delegates = [given('dddd4444'), given('bbbb2222'), given('cccc3333', { revokedAt: new Date().toISOString() })]; h.host.pairings = [row({ id: 'pair-9' })]; await h.banner.refresh(); await flush()
    expect(moved.filter(what => what !== 'a part').sort()).toEqual(['aaaa1111', 'cccc3333', 'pair-1']); expect(h.at('bbbb2222')).toBe(stays); expect(document.activeElement).toBe(sure); expect(h.onChange).toHaveBeenCalled()
  })

  it('keeps the focus on what was pressed when a pairing could not be refused', async () => {
    const h = beside([], async () => ({ status: 500, body: { ok: false, error: 'disk full' } })); h.host.pairings = [row()]; await h.banner.refresh()
    h.press('pair-1', '拒绝'); await flush(); await flush(); expect([h.shows('pair-1').at(-1), h.focused()]).toEqual([`没能拒绝${WHICH}：disk full`, '拒绝']); expect(h.at('pair-1').querySelector('.is-danger')!.textContent).toBe(`没能拒绝${WHICH}：disk full`)
  })
})
