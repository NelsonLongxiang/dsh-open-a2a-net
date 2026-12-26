// @vitest-environment jsdom
/** 「建队」: the sessions are ticked in the dialog (the board shows only those that have a team), and one that is outside the network joins on the way. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { CanvasAction } from '../src/canvas-ops'
import type { UnloadedSession } from '../src/planning-types'
import { createPlanningView } from '../src/planning-view'
import { NODE_H, NODE_W } from '../src/world'

const clean: Array<() => void> = []
beforeEach(() => vi.stubGlobal('fetch', () => { throw Error('no network in this spec') }))
afterEach(() => { clean.splice(0).reverse().forEach(fn => fn()); vi.unstubAllGlobals(); document.body.replaceChildren() })

const session = (id: string, name: string, more = {}) => ({ id, label: id, name, team: `dsh/${id}`, joined: true, live: true, ...more })
const teamed = session('c', '丙'), outside = session('b', '乙', { joined: false }), free = session('a', '甲')
const input = { sessions: [teamed, outside, free], teams: [{ name: '老队', members: [{ id: 'c' }] }], peerCount: 0 }

/** The board; `answers` are what the host says to one action after the other (true when it says nothing), `unloaded` its sessions that are not loaded. */
function board(answers: Array<boolean | Promise<boolean>> = [], unloaded: () => Promise<UnloadedSession[]> = async () => []) {
  const actions: CanvasAction[] = []
  const v = createPlanningView({ onDirty() {}, onLampClick() {}, unloadedSessions: unloaded, onCanvasAction: async a => { actions.push(a); return answers.shift() ?? true }, viewSize: () => ({ w: 1000, h: 800 }) })
  document.body.append(v.root); clean.push(() => v.destroy()); v.reconcile(input)
  const press = (text: string, within = '') => Array.from(v.root.querySelectorAll<HTMLButtonElement>(`${within} button`)).find(b => b.textContent === text)!.click()
  const field = () => v.root.querySelector<HTMLInputElement>('.p-dialog-input')!
  const rows = () => Array.from(v.root.querySelectorAll<HTMLLabelElement>('.p-dialog-list label'))
  const tick = (...names: string[]) => { for (const row of rows()) if (names.includes(row.querySelector('.p-nodename')!.textContent!)) row.click() }
  const make = (name: string) => { field().value = name; press('组建', '.p-dialog') }
  const shown = () => rows().map(row => `${row.querySelector('input')!.checked ? '✓' : ''}${row.textContent}`)
  return { v, actions, press, field, rows, tick, make, shown, wrong: () => v.root.querySelector('.p-dialog-err')?.textContent }
}
const settled = async () => { for (let n = 0; n < 8; n++) await Promise.resolve() }
function key(el: Element, value: string, shiftKey = false) { const event = new KeyboardEvent('keydown', { key: value, shiftKey, bubbles: true, cancelable: true }); el.dispatchEvent(event); return event }

const lying = (n: number): UnloadedSession[] => Array.from({ length: n }, (_, i) => ({ id: `s${i}`, label: `dsh-s${i}`, name: `旧会话 ${i}`, workspace: i % 2 === 0 ? '/work/采购' : '/work/Books' }))
const finder = (b: ReturnType<typeof board>) => b.v.root.querySelector<HTMLInputElement>('.p-dialog input[type=search]')!
const look = (b: ReturnType<typeof board>, words: string) => { finder(b).value = words; finder(b).dispatchEvent(new Event('input')) }

it('with nothing picked on the board it lists the sessions of this host: free ones, those outside the network, those with a team', () => {
  const b = board(); b.press('建队')
  expect(b.shown()).toEqual(['甲', '乙未入网', '丙队×1'])
  expect(document.activeElement).toBe(b.field())
})

it('one that is outside the network joins first; the team is made when the host has let it in', async () => {
  let let_in!: (ok: boolean) => void
  const b = board([new Promise<boolean>(resolve => { let_in = resolve })]); b.press('建队'); b.tick('甲', '乙'); b.make('核对组')
  await settled(); expect(b.actions).toEqual([{ type: 'join-network', id: 'b' }])
  let_in(true); await settled()
  expect(b.actions.slice(1)).toEqual([{ type: 'create-team', name: '核对组', ids: ['a', 'b'], created: true }])
  expect(b.v.root.querySelector('.p-frame[data-name="核对组"]')).not.toBeNull()
})

it('a session the host does not let in: no team, the dialog names it and keeps the draft; without it the team is made', async () => {
  const b = board([false]); b.press('建队'); b.tick('甲', '乙'); b.make('核对组'); await settled()
  expect(b.actions).toEqual([{ type: 'join-network', id: 'b' }])
  expect(b.wrong()).toBe('「乙」没能入网，团队没有建'); expect(b.field().value).toBe('核对组')
  b.field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true })); await settled()
  expect(b.actions).toHaveLength(1) // Enter is still down: the host is not asked again
  b.tick('乙'); b.press('组建', '.p-dialog'); await settled()
  expect(b.actions.slice(1)).toEqual([{ type: 'create-team', name: '核对组', ids: ['a'], created: true }])
})

/** 「远端」 is another host's, picked on the board: it is on the board as long as that host lists it. */
const far = { ...input, remoteTeams: [{ team: 'other/01234567', name: '远端', via: 'https://10.0.0.5:8787' }] }
function withFar(answers: Array<boolean | Promise<boolean>> = []) {
  const b = board(answers); b.v.reconcile(far)
  for (const type of ['pointerdown', 'pointerup']) b.v.root.querySelector('.p-node[data-id^="member-"]')!.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX: 5, clientY: 5 }))
  b.press('建队'); expect(b.shown()[0]).toBe('✓远端')
  return b
}

it.each(['and one here', 'alone'])('a card of another host, ticked %s, is gone from the board: the dialog says who', async how => {
  const b = withFar(); if (how !== 'alone') b.tick('甲')
  b.v.reconcile(input); b.make('核对组'); await settled()
  expect(b.actions).toEqual([]); expect(b.wrong()).toBe('「远端」现在不在网络里，请重新选择'); expect(b.field().value).toBe('核对组')
  b.tick('远端'); if (how === 'alone') b.tick('甲')
  b.press('组建', '.p-dialog'); await settled()
  expect(b.actions).toEqual([{ type: 'create-team', name: '核对组', ids: ['a'], created: true }])
})

it.each(['甲', '远端'])('「%s」 leaves while another one is let in: no team without it, and the dialog says who', async who => {
  let let_in!: (ok: boolean) => void
  const b = withFar([new Promise<boolean>(resolve => { let_in = resolve })]); b.tick('甲', '乙'); b.make('核对组'); await settled()
  b.v.reconcile(who === '甲' ? { ...far, sessions: [teamed, outside] } : input)
  let_in(true); await settled()
  expect(b.actions).toEqual([{ type: 'join-network', id: 'b' }]); expect(b.wrong()).toBe(`「${who}」现在不在网络里，请重新选择`)
})

it.each([true, false])('one that was just let in leaves while the next one asks (which is let in: %s): no team without it, and the dialog says who', async next => {
  let answer!: (ok: boolean) => void
  const b = board([true, new Promise<boolean>(resolve => { answer = resolve }), true], async () => [{ id: 'x', label: 'dsh-x', name: '没载入的' }])
  b.press('建队'); await settled(); b.tick('乙', '没载入的'); b.make('核对组'); await settled()
  expect(b.shown()).toEqual(['甲', '✓乙', '丙队×1', '✓没载入的未入网'])
  b.v.reconcile(input); answer(next); await settled()
  if (!next) { expect(b.wrong()).toBe('「没载入的」没能入网，团队没有建'); b.press('组建', '.p-dialog'); await settled() }
  expect(b.actions).toEqual([{ type: 'join-network', id: 'b' }, { type: 'join-network', id: 'x' }]); expect(b.wrong()).toBe('「乙」现在不在网络里，请重新选择'); expect(b.field().value).toBe('核对组')
})

it('what is changed while they are let in counts: the name, and who is ticked', async () => {
  let let_in!: (ok: boolean) => void
  const b = board([false, new Promise<boolean>(resolve => { let_in = resolve })]); b.press('建队'); b.tick('甲', '乙', '丙'); b.make('核对组'); await settled()
  expect(b.wrong()).toContain('没能入网'); b.press('组建', '.p-dialog'); await settled(); expect(b.wrong()).toBe('')
  b.tick('甲'); b.field().value = '改名组'; let_in(true); await settled()
  expect(b.actions.at(-1)).toEqual({ type: 'create-team', name: '改名组', ids: ['b', 'c'], created: true })
})

it('while they are let in it says so, a second press sends nothing, and cancelling makes no team', async () => {
  let let_in!: (ok: boolean) => void
  const b = board([new Promise<boolean>(resolve => { let_in = resolve })]); b.press('建队'); b.tick('乙'); b.field().value = '核对组'
  const ok = Array.from(b.v.root.querySelectorAll<HTMLButtonElement>('.p-dialog button'))[0]!
  ok.focus(); ok.click(); await settled()
  expect([ok.textContent, ok.disabled]).toEqual(['正在入网…', true]); expect(document.activeElement).toBe(b.field())
  key(b.field(), 'Enter'); await settled(); expect(b.actions).toHaveLength(1)
  b.press('取消', '.p-dialog'); let_in(true); await settled()
  expect(b.actions).toHaveLength(1)
})

it("the name of another host's team: nobody is added to it", async () => {
  const b = board(); b.v.reconcile({ ...input, peers: [{ url: 'https://10.0.0.5:8787' }], peerOrg: [{ url: 'https://10.0.0.5:8787', org: [{ name: '别家的队', team: 'other/canvas/别家的队', members: [] }] }] })
  b.press('建队'); b.tick('甲'); b.make('别家的队'); await settled()
  expect(b.actions).toEqual([]); expect(b.wrong()).toContain('别的主机有同名的队')
})

it("a new team's cards sit side by side inside its frame, which lies on nothing; a card with another team stays where it is", async () => {
  const b = board([], async () => [{ id: 'x', label: 'dsh-x', name: '没载入的' }]); b.press('建队'); await settled()
  const place = (within: string) => { const { style: s } = b.v.root.querySelector<HTMLElement>(within)!; return { x: parseFloat(s.left), y: parseFloat(s.top), w: parseFloat(s.width) || NODE_W, h: parseFloat(s.height) || NODE_H } }
  const card = (id: string) => place(`.p-node[data-id="${id}"]`), before = card('c')
  b.tick('甲', '乙', '丙', '没载入的'); b.make('核对组'); await settled()
  const frame = place('.p-frame[data-name="核对组"]')
  const inside = (r: typeof frame) => r.x >= frame.x && r.y >= frame.y && r.x + r.w <= frame.x + frame.w && r.y + r.h <= frame.y + frame.h
  expect(['a', 'b', 'x', 'c'].map(id => inside(card(id)))).toEqual([true, true, true, false])
  expect(card('c')).toEqual(before)
  const apart = (r: typeof frame, s: typeof frame) => r.x + r.w <= s.x || s.x + s.w <= r.x || r.y + r.h <= s.y || s.y + s.h <= r.y
  expect([apart(card('a'), card('b')), apart(card('a'), card('x')), apart(card('b'), card('x')), apart(frame, place('.p-frame[data-name="老队"]'))]).toEqual([true, true, true, true])
  expect(b.v.root.querySelector('.p-node[data-id="x"]')!.textContent).toContain('没载入的')
})

it('the name of a team that exists: who is ticked joins it', async () => {
  const b = board(); b.press('建队'); b.tick('甲', '乙'); b.make('老队'); await settled()
  expect(b.actions).toEqual([{ type: 'join-network', id: 'b' }, { type: 'add-member', team: '老队', ids: ['a', 'b'] }])
})

it('the title says how many are ticked; what was wrong goes with the next change', () => {
  const b = board(), title = (of = b) => of.v.root.querySelector('.p-dialog-title')!.textContent; b.press('建队')
  b.make('核对组'); expect([title(), b.wrong()]).toEqual(['组建团队', '先勾上要进队的会话'])
  b.tick('甲', '乙'); expect([title(), b.wrong()]).toEqual(['组建团队（已选 2 个会话）', ''])
  b.make('123'); expect(b.wrong()).toContain('纯数字')
  b.field().dispatchEvent(new Event('input')); expect(b.wrong()).toBe('')
  b.tick('甲', '乙'); expect(title()).toBe('组建团队')
  expect(title(withFar())).toBe('组建团队（已选 1 个会话）') // picked on the board
})

it('nobody ticked, or a name the host would refuse: it says so and keeps the draft', async () => {
  const b = board(); b.press('建队'); b.make('核对组')
  expect(b.wrong()).toBe('先勾上要进队的会话'); expect(b.field().value).toBe('核对组')
  b.tick('甲')
  for (const name of ['', 'roster:Retired', 'a/b', '123', 'x'.repeat(41)]) { b.make(name); expect(b.wrong()).toContain('队名需') }
  await settled(); expect(b.actions).toEqual([])
})

it('opened for one session in the node list: that one is ticked, on top', async () => {
  const b = board(); b.press('节点', '.p-toolbar')
  const row = Array.from(b.v.root.querySelectorAll('.p-noderow')).find(r => r.textContent!.includes('甲'))!
  Array.from(row.querySelectorAll('button')).find(x => x.textContent === '入队▸')!.click(); b.press('新团队…', '[aria-label=加入团队]')
  expect(b.shown()).toEqual(['✓甲', '乙未入网', '丙队×1'])
  b.field().value = '核对组'; key(b.field(), 'Enter'); await settled()
  expect(b.actions).toEqual([{ type: 'create-team', name: '核对组', ids: ['a'], created: true }])
})

it.each(['left the network', 'is gone'])('a ticked session that %s meanwhile: choose again, the draft stays', async how => {
  const b = board(); b.press('建队'); b.tick('甲')
  b.v.reconcile({ ...input, sessions: [teamed, outside, ...(how === 'is gone' ? [] : [{ ...free, joined: false }])] })
  b.make('核对组'); await settled()
  expect(b.actions).toEqual([]); expect(b.wrong()).toContain('重新选择'); expect(b.field().value).toBe('核对组')
})

it('a session is found by its handle and by its id too', async () => {
  const b = board([], async () => lying(9)); b.press('建队'); await settled()
  for (const [words, names] of [['DSH/A', ['甲']], ['s7', ['旧会话 7']], ['books', ['旧会话 1', '旧会话 3', '旧会话 5', '旧会话 7']]] as const) {
    look(b, words); expect(b.rows().map(row => row.querySelector('.p-nodename')!.textContent), words).toEqual(names)
  }
})

it('a press can focus a field, the wheel scrolls the list, and the board behind stays as it is', () => {
  const b = board(); b.press('建队')
  const zoom = () => /\d+%/.exec(b.v.root.querySelector('.p-toolbar')!.textContent!)![0], before = zoom()
  for (const event of [new MouseEvent('pointerdown', { bubbles: true, cancelable: true }), new WheelEvent('wheel', { deltaY: 400, bubbles: true, cancelable: true })]) {
    b.rows()[0]!.dispatchEvent(event); expect(event.defaultPrevented).toBe(false)
  }
  expect(zoom()).toBe(before)
})

it.each([[false, 0, 6], [true, 0, 6], [false, 9, 16], [true, 9, 16]])('Tab (shift=%s) stays inside the dialog, with %s sessions that are not loaded', async (shift, unloaded, count) => {
  const b = board([], async () => lying(unloaded)); b.press('建队'); await settled()
  const stops = Array.from(b.v.root.querySelectorAll<HTMLElement>('.p-dialog-panel input,.p-dialog-panel button')).filter(el => !el.hidden)
  expect(stops).toHaveLength(count)
  const reached = new Set<Element>()
  for (let n = 0; n < stops.length * 2; n++) { expect(key(document.activeElement!, 'Tab', shift).defaultPrevented).toBe(true); reached.add(document.activeElement!) }
  expect(reached).toEqual(new Set(stops)); expect(document.activeElement).toBe(b.field())
})

it('sessions the host has not loaded come after those of the poll, none twice, and join as they are', async () => {
  const b = board([], async () => [{ id: 'x', label: 'dsh-x', name: '没载入的' }, { id: 'a', label: 'dsh-a' }, { id: 'y', label: 'dsh-y' }])
  b.press('建队'); expect(b.shown()).toEqual(['甲', '乙未入网', '丙队×1'])
  await settled(); expect(b.shown()).toEqual(['甲', '乙未入网', '丙队×1', '没载入的未入网', 'dsh-y未入网'])
  b.tick('甲', '没载入的'); b.make('核对组'); await settled()
  expect(b.actions).toEqual([{ type: 'join-network', id: 'x' }, { type: 'create-team', name: '核对组', ids: ['a', 'x'], created: true }])
})

it('many sessions: one is found by its name or its folder, and what is ticked stays in sight', async () => {
  const b = board([], async () => lying(9)); b.press('建队')
  expect(finder(b).hidden).toBe(true)
  await settled(); expect(finder(b).hidden).toBe(false); expect(b.rows()).toHaveLength(12)
  b.tick('甲'); look(b, ' bOOks '); expect(b.shown()).toEqual(['✓甲', '旧会话 1未入网', '旧会话 3未入网', '旧会话 5未入网', '旧会话 7未入网'])
  look(b, '会话 3'); expect(b.shown()).toEqual(['✓甲', '旧会话 3未入网'])
  look(b, ''); expect(b.rows()).toHaveLength(12)
})

it('what was looked for and ticked is found when the rest arrives late', async () => {
  let arrive!: (found: UnloadedSession[]) => void
  const b = board([], () => new Promise(resolve => { arrive = resolve })); b.press('建队'); b.tick('丙')
  const box = b.rows()[2]!.querySelector('input')!; box.focus()
  arrive(lying(9)); await settled()
  expect(b.shown().slice(0, 4)).toEqual(['甲', '乙未入网', '✓丙队×1', '旧会话 0未入网']); expect(document.activeElement).toBe(box)
})

it('the host does not say which are not loaded: the others can still be picked, and the dialog says what to do', async () => {
  const b = board([], async () => { throw Error('down') }); b.press('建队'); await settled()
  expect(b.shown()).toEqual(['甲', '乙未入网', '丙队×1'])
  expect(b.v.root.querySelector('.p-dialog-hint')!.textContent).toContain('没载入的会话没读出来：先在 DSH 里打开它，再来建队。')
})
