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
      const expected = kind === 'denied' ? 'test source denied <b>text only</b>' : kind === 'network' ? 'synthetic network offline' : '主机未确认'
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
