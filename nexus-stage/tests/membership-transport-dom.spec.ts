// @vitest-environment jsdom
/** Exercise the production boot/HTTP adapter, never a real membership service. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// jsdom here has no Web Storage (opaque origin): every test gets empty in-memory local and session storage.
function memoryStorage(): Storage {
  const m = new Map<string, string>()
  return {
    get length() { return m.size }, clear: () => { m.clear() }, getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null, removeItem: (k) => { m.delete(k) }, setItem: (k, v) => { m.set(k, String(v)) },
  }
}
beforeEach(() => {
  vi.resetModules(); vi.useFakeTimers()
  Object.defineProperty(window, 'localStorage', { value: memoryStorage(), configurable: true })
  Object.defineProperty(window, 'sessionStorage', { value: memoryStorage(), configurable: true })
  document.body.innerHTML = '<div id="app"></div>'
})
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); document.body.replaceChildren() })
const session = { id: 'session-member', label: 'member', name: '候选成员', team: 'dsh/member', joined: true, live: true }
const state = { sessions: [session], canvas: { teams: [{ name: 'test-team', team: 'dsh/canvas/test-team', members: [] }] }, peers: [], remote: [], tasks: [], tasksDead: [], activity: [] }

describe('membership HTTP adapter: confirmed outcomes and visible failures', () => {
  it.each(['denied', 'non-json', 'missing-ok', 'null-body', 'network', 'confirmed'] as const)('handles %s without assuming a successful add', async kind => {
    const writes: Record<string, unknown>[] = []
    const api = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input)
      if (path === '/__dsh_a2a/canvas' && init?.method === 'POST') {
        writes.push(JSON.parse(String(init.body)))
        if (kind === 'network') throw Error('synthetic network offline')
        if (kind === 'non-json') return new Response('not json', { status: 200 })
        if (kind === 'null-body') return new Response('null', { status: 200 })
        if (kind === 'missing-ok') return Response.json({ members: [] })
        return Response.json(kind === 'confirmed' ? { ok: true } : { ok: false, error: 'test source denied <b>text only</b>' }, { status: kind === 'denied' ? 403 : 200 })
      }
      if (path === '/__dsh_a2a/state') return Response.json(state)
      if (path === '/__dsh_a2a/canvas-layout') return Response.json({ layout: { version: 1, nodes: {}, frames: { 'test-team': { x: 0, y: 0, w: 400, h: 300 } } } })
      if (path === '/__dsh_a2a/session-log') return Response.json({ ok: true, sessions: [], count: 0 })
      if (path === '/__dsh_a2a/nodes') return Response.json({ bindings: [] })
      if (path === '/__dsh_a2a/superagent/teams') return Response.json({ teams: [] })
      if (path.startsWith('/__dsh_a2a/superagent')) return new Response('{}', { status: 404 })
      if (path === '/__dsh_a2a/owner-settings') return Response.json({ ok: true })
      throw Error('Unexpected test request ' + path)
    })
    vi.stubGlobal('fetch', api)
    await import('../src/main')
    await vi.waitFor(() => expect(document.querySelector('.wb-dir-group')).not.toBeNull())
    ;[...document.querySelectorAll<HTMLElement>('.wb-item-label')].find(item => item.textContent === 'test-team')!.click()
    const form = document.querySelector<HTMLFormElement>('.wb-inspector .wb-member-add')!
    const manual = form.querySelector<HTMLInputElement>('input')!
    manual.value = 'remote/seat'
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(form.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled).toBe(false))
    expect(writes).toEqual([{ action: 'add-member', name: 'test-team', id: 'remote/seat' }])
    if (kind === 'confirmed') {
      expect(form.querySelector('[role=status]')?.textContent).toContain('添加请求已确认')
      expect(manual.value).toBe('')
    } else {
      const expected = kind === 'denied' ? 'test source denied <b>text only</b>' : kind === 'network' ? '连不上宿主：它停了，或者网络断了' : '主机未确认'
      expect(form.querySelector('[role=alert]')?.textContent).toContain(expected)
      expect(manual.value).toBe('remote/seat')
      expect(form.querySelector('b')).toBeNull()
      await vi.advanceTimersByTimeAsync(3100)
      expect(document.querySelector('.wb-inspector [role=alert]')?.textContent).toContain(expected)
      expect(writes).toHaveLength(1)
    }
  })
})

it('the board says which harness a member of another host runs in, and follows when it says another', async () => {
  let harness: string | undefined
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const path = String(input)
    if (path === '/__dsh_a2a/state') return Response.json({ ...state, peers: [{ url: 'http://peer.example', link: 'linked' }], remote: [{ team: 'seat/0123456789abcdef', name: 'seat', via: 'http://peer.example', harness }] })
    if (path === '/__dsh_a2a/canvas-layout') return Response.json({ layout: { version: 1, nodes: {}, frames: {} } })
    if (path === '/__dsh_a2a/session-log') return Response.json({ ok: true, sessions: [], count: 0 })
    if (path === '/__dsh_a2a/nodes') return Response.json({ bindings: [] })
    return new Response('{}', { status: 404 })
  })
  await import('../src/main')
  const said = () => document.querySelector('.p-node[data-id="member-seat-0123456789abcdef"] .sub')?.textContent
  await vi.waitFor(() => expect(said()).toBe('harness 未知\nseat/0123456789abcdef'))
  harness = 'antigravity'
  await vi.advanceTimersByTimeAsync(3100)
  await vi.waitFor(() => expect(said()).toBe('Antigravity\nseat/0123456789abcdef'))
  // The board's search finds it by that, and says it in the hit.
  const box = document.querySelector<HTMLInputElement>('.p-search-input')!
  box.value = 'antigrav'
  box.dispatchEvent(new Event('input', { bubbles: true }))
  expect([...document.querySelectorAll('.p-search-hit')].map(hit => hit.textContent)).toEqual(['seat · Antigravity · seat/0123456789abcdef'])
})

it('a new team of sessions the host has not loaded: answers from before the last write arrive after it, and it stays in one piece', async () => {
  const names: Record<string, string> = { 'session-x': '广告花费', 'session-y': '领星导表' }, joined: string[] = [], members: string[] = [], held: Array<() => void> = []
  let made = false, hold = false
  const now = () => ({ ...state,
    sessions: [session, ...joined.map(id => ({ id, label: id, name: names[id], team: `dsh/${id}`, joined: true, live: false }))],
    canvas: { teams: [{ name: 'test-team', team: 'dsh/canvas/test-team', members: [{ id: session.id }] }, ...(made ? [{ name: '投放组', team: 'dsh/canvas/投放组', members: members.map(id => ({ id })) }] : [])] } })
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input), body = init?.body === undefined ? undefined : JSON.parse(String(init.body)) as { action: string; id: string }
    if (path === '/__dsh_a2a/state') { const answer = Response.json(now()); if (hold) await new Promise<void>(go => held.push(go)); return answer }
    if (path === '/__dsh_a2a/join') { if (body !== undefined) joined.push(body.id); return Response.json({ sessions: Object.keys(names).map(id => ({ id, label: id, name: names[id] })) }) }
    if (path === '/__dsh_a2a/canvas') { if (body!.action === 'create') made = true; else members.push(body!.id); return Response.json({ ok: true }) }
    if (path === '/__dsh_a2a/canvas-layout') return Response.json({ layout: null, ok: true })
    if (path === '/__dsh_a2a/nodes') return Response.json({ bindings: [] })
    return new Response('{}', { status: 404 })
  })
  await import('../src/main')
  await vi.waitFor(() => expect(document.querySelector('.p-node')).not.toBeNull())
  const press = (within: string, text: string) => [...document.querySelectorAll<HTMLButtonElement>(`${within} button`)].find(b => b.textContent === text)!.click()
  press('#dsh-plan', '建队')
  await vi.waitFor(() => expect(document.querySelectorAll('.p-dialog-list label')).toHaveLength(3))
  for (const row of document.querySelectorAll<HTMLElement>('.p-dialog-list label')) if (row.textContent !== '候选成员队×1') row.click()
  document.querySelector<HTMLInputElement>('.p-dialog-input')!.value = '投放组'; hold = true; press('.p-dialog', '组建')
  await vi.waitFor(() => { expect(members).toEqual(['session-x', 'session-y']); expect(held).toHaveLength(3) })
  const places = () => [...document.querySelectorAll<HTMLElement>('.p-node')].map(el => [el.querySelector('.p-name')?.textContent ?? el.textContent, el.style.left, el.style.top])
  const before = places(); expect(before).toHaveLength(3)
  for (const go of held.splice(0)) { go(); await vi.advanceTimersByTimeAsync(20) }
  expect(places()).toEqual(before)
  const frame = document.querySelector<HTMLElement>('.p-frame[data-name="投放组"]')!, px = (el: HTMLElement, side: 'left' | 'top' | 'width' | 'height') => parseFloat(el.style[side])
  for (const el of [...document.querySelectorAll<HTMLElement>('.p-node')].slice(1)) {
    expect(px(el, 'left')).toBeGreaterThanOrEqual(px(frame, 'left')); expect(px(el, 'left')).toBeLessThan(px(frame, 'left') + px(frame, 'width'))
    expect(px(el, 'top')).toBeGreaterThanOrEqual(px(frame, 'top')); expect(px(el, 'top')).toBeLessThan(px(frame, 'top') + px(frame, 'height'))
  }
})

it.each([
  ['/__dsh_a2a/state', 'state 轮询失败：宿主 20 秒没有回应'], ['/__dsh_a2a/canvas-layout', 'canvas layout 获取失败：宿主 20 秒没有回应'], ['/__dsh_a2a/nodes', undefined],
])('a host slow at %s is asked once at a time; given up on, it is asked again', async (slow, words) => {
  const limits: AbortController[] = [], waiting: Array<() => void> = [], asked: string[] = []
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => { expect(ms).toBe(20_000); const c = new AbortController(); limits.push(c); return c.signal })
  const answers: Record<string, unknown> = { '/__dsh_a2a/state': state, '/__dsh_a2a/session-log': { ok: true, sessions: [], count: 0 } }
  vi.stubGlobal('fetch', vi.fn((path: string, init?: RequestInit) => {
    asked.push(path)
    const answer = () => Response.json(answers[path] ?? { ok: true, layout: null, bindings: [], teams: [] })
    if (path !== slow || waiting.length > 0) return Promise.resolve(answer())
    return new Promise<Response>((done, fail) => { waiting.push(() => { done(answer()) }); init?.signal?.addEventListener('abort', () => { fail(init.signal!.reason) }) })
  }))
  const times = () => asked.filter(path => path === '/__dsh_a2a/state').length
  await import('../src/main')
  await vi.advanceTimersByTimeAsync(9_500); expect([times(), waiting.length]).toEqual([1, 1])
  limits.at(-1)!.abort(new DOMException('signal timed out', 'TimeoutError')); await vi.advanceTimersByTimeAsync(100)
  const badge = [...document.querySelectorAll<HTMLElement>('[role=alert]')].find(e => e.style.display === 'block')
  expect(badge?.textContent).toBe(words)
  await vi.advanceTimersByTimeAsync(3_000); expect(times()).toBe(2)
  expect(badge?.style.display).toBe(words === undefined ? undefined : 'none')
  await vi.advanceTimersByTimeAsync(3_000); expect(times()).toBe(3)
  vi.mocked(AbortSignal.timeout).mockRestore()
})

it.each(['comes', 'is given up on'])('an answer that was asked for before the one shown and %s after it changes nothing', async how => {
  const held: Array<{ done(answer: Response): void; fail(why: unknown): void }> = []
  vi.stubGlobal('fetch', vi.fn((path: string) => path === '/__dsh_a2a/state' ? new Promise<Response>((done, fail) => { held.push({ done, fail }) })
    : Promise.resolve(Response.json({ ok: true, sessions: [], count: 0, layout: null, bindings: [], teams: [] }))))
  const named = (name: string): Response => Response.json({ ...state, sessions: [{ ...session, name }] })
  const shown = (): Array<string | null> => [...document.querySelectorAll('.wb-item-label')].map(label => label.textContent)
  await import('../src/main')
  document.dispatchEvent(new Event('visibilitychange'))
  // The pages of the cases above still listen to this document: this one's are the first and the last.
  await vi.waitFor(() => expect(held.length).toBeGreaterThan(1))
  held.at(-1)!.done(named('新名字')); await vi.advanceTimersByTimeAsync(100)
  expect(shown()).toContain('新名字')
  if (how === 'comes') held[0]!.done(named('旧名字')); else held[0]!.fail(new DOMException('signal timed out', 'TimeoutError'))
  await vi.advanceTimersByTimeAsync(100)
  expect(shown()).toContain('新名字')
  expect([...document.querySelectorAll<HTMLElement>('[role=alert]')].filter(badge => badge.style.display === 'block')).toEqual([])
  // The clock goes on, and the next one is shown.
  await vi.advanceTimersByTimeAsync(3_000); held.at(-1)!.done(named('再改名')); await vi.advanceTimersByTimeAsync(100)
  expect(shown()).toContain('再改名')
})

it.each(['comes', 'is given up on'])('a layout that was asked for before the state shown and %s after it changes nothing on the board', async how => {
  const held: Array<{ done(answer: Response): void; fail(why: unknown): void }> = []
  let name = '旧名字'
  vi.stubGlobal('fetch', vi.fn((path: string) => path === '/__dsh_a2a/canvas-layout' ? new Promise<Response>((done, fail) => { held.push({ done, fail }) })
    : Promise.resolve(Response.json(path === '/__dsh_a2a/state' ? { ...state, sessions: [{ ...session, name }], canvas: { teams: [{ ...state.canvas.teams[0]!, members: [{ id: session.id }] }] } } : { ok: true, sessions: [], count: 0, bindings: [], teams: [] }))))
  const board = (): string[] => [...document.querySelectorAll('.p-node')].map(e => /[新旧]名字/.exec(e.textContent!)?.[0] ?? e.textContent!), none = (): Response => Response.json({ ok: true, layout: null })
  const faults = (): Element[] => [...document.querySelectorAll<HTMLElement>('[role=alert]')].filter(badge => badge.style.display === 'block')
  await import('../src/main')
  await vi.waitFor(() => expect(held).toHaveLength(1))
  name = '新名字'; document.dispatchEvent(new Event('visibilitychange'))
  await vi.waitFor(() => expect(held.length).toBeGreaterThan(1)); await vi.advanceTimersByTimeAsync(100)
  if (how === 'comes') { held.at(-1)!.done(none()); await vi.advanceTimersByTimeAsync(100); expect(board()).toEqual(['新名字']); held[0]!.done(none()) }
  else { held[0]!.fail(new DOMException('signal timed out', 'TimeoutError')); await vi.advanceTimersByTimeAsync(100); expect(faults()).toEqual([]); held.at(-1)!.done(none()) }
  await vi.advanceTimersByTimeAsync(100)
  expect([board(), faults()]).toEqual([['新名字'], []])
})

it.each([
  ['confirmed', () => Response.json({ ok: true }), undefined], ['refused', () => Response.json({ ok: false, error: '席位不在本机' }, { status: 409 }), '没有成功：席位不在本机'],
  ['no words', () => new Response('<html>bad gateway', { status: 502 }), '没有成功：HTTP 502'],
] as const)('whether a member takes work: %s', async (_kind, answer, words) => {
  const seat = { ...session, accepting: true }, now = { ...state, sessions: [seat], canvas: { teams: [{ name: 'test-team', team: 'dsh/canvas/test-team', members: [{ id: seat.id, live: true, joined: true }] }] } }
  const asked: Array<[string, unknown]> = []
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    asked.push([path, init?.body === undefined ? undefined : JSON.parse(String(init.body))])
    if (path === '/__dsh_a2a/user/member/accept') return answer()
    return Response.json(path === '/__dsh_a2a/state' ? now : { ok: true, sessions: [], count: 0, layout: null, bindings: [], teams: [] })
  }))
  await import('../src/main')
  await vi.waitFor(() => expect(document.querySelector('.wb-dir-group')).not.toBeNull())
  ;[...document.querySelectorAll<HTMLElement>('.wb-item-label')].find(item => item.textContent === 'test-team')!.click()
  const press = document.querySelector<HTMLButtonElement>('.wb-inspector .wb-member-row .wb-member-submit')!, before = asked.length
  press.click()
  await vi.waitFor(() => expect(press.hasAttribute('aria-busy')).toBe(false))
  expect(asked[before]).toEqual(['/__dsh_a2a/user/member/accept', { id: seat.id, action: 'off' }])
  expect(press.parentElement!.nextElementSibling?.matches('[role=alert]') === true ? press.parentElement!.nextElementSibling.textContent : undefined).toBe(words)
  expect(asked.slice(before + 1).some(([path]) => path === '/__dsh_a2a/state')).toBe(words === undefined) // taken: read back at once
})

it('what stands in front of the host and answers with a page of its own is told in words', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path: string) => path === '/__dsh_a2a/state' ? new Response('<html>please sign in', { status: 200 }) : Response.json({ ok: true, layout: null, bindings: [], teams: [] })))
  await import('../src/main')
  const badge = () => [...document.querySelectorAll<HTMLElement>('[role=alert]')].find(e => e.style.display === 'block')?.textContent
  await vi.waitFor(() => expect(badge()).toBe('state 轮询失败：答复读不出来（HTTP 200）'))
})
