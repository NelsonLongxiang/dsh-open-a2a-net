// @vitest-environment jsdom
/** Browser entry wiring against a fake Cordis context (PR #1451 review). */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { A2aControl } from '../../src/client/A2aControl.tsx'
import { TeamRequestTab } from '../../src/client/TeamRequestTab.tsx'
import * as back from '../../src/client/back-to-workbench.ts'
import { apply, inject } from '../../src/client/index.ts'

vi.mock('../../src/client/back-to-workbench.ts', { spy: true })

const SESSION_ID = 'agent-1' as never

function fakeContext(nodes = true) {
  const open = vi.fn()
  const register = vi.fn(() => () => {})
  const injectSlot = vi.fn((_name: string, build: () => () => void) => build())
  const rightTabs = vi.fn(() => () => {})
  const effect = vi.fn((run: () => () => void) => run())
  const services: Record<string, unknown> = { sidebarRightTabs: { register: rightTabs }, slots: { inject: injectSlot, register }, locale: { bind: () => (key: string) => key } }
  const lateInject = vi.fn((names: string[], run: (scope: unknown) => void) => { if (names.every(name => name in services)) run({ ...services, effect }) })
  const localeRegister = vi.fn()
  const ctx = {
    locale: { register: localeRegister },
    effect,
    inject: lateInject,
    slots: { inject: injectSlot, register },
    sessions: {},
    // The page's main view, as every supported host has it; the sessions service opens nothing.
    get: (name: string) => name === 'uiWorkspace' ? { openSession: open } : undefined,
  }
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
    ok: true,
    status: 200,
    json: async () => url === '/__dsh_a2a/state' ? { nodes } : { teams: [{ id: 'ops', canvas: 'ops', address: 'dsh/canvas/ops', open: true }] },
  })))
  return { ctx, effect, localeRegister, lateInject, injectSlot, register, open, rightTabs }
}

afterEach(() => { vi.unstubAllGlobals() })

describe('browser entry apply()', () => {
  it('registers dictionaries, the sidebar seat, and opens the session a row names in the main view', async () => {
    const f = fakeContext()
    apply(f.ctx as never)
    expect(back.backToWorkbench).toHaveBeenCalledTimes(1) // a login that began at the workbench ends here
    expect(inject).toEqual(['slots', 'sessions', 'locale'])
    expect(f.localeRegister).toHaveBeenCalledWith('a2aNet', expect.objectContaining({ zh: expect.any(Object), en: expect.any(Object) }))
    await vi.waitFor(() => expect(f.injectSlot).toHaveBeenCalledWith('sidebar.footer.action', expect.any(Function)))
    const [options, component] = f.register.mock.calls.find(([opts]) => opts.name === 'sidebar.footer.action') ?? []
    expect(component).toBe(A2aControl)
    expect(options).toMatchObject({ name: 'sidebar.footer.action', id: 'a2a', order: 10, locale: 'a2aNet' })
    options.inject().openSession(SESSION_ID)
    expect(f.open).toHaveBeenCalledWith(SESSION_ID)
    expect(f.lateInject).toHaveBeenCalledWith(['uiWorkspace', 'sessions', 'workspaces', 'slots', 'locale'], expect.any(Function))
  })

  it('registers both right-bar tab types and bodies through the late sidebarRightTabs service', async () => {
    const f = fakeContext()
    apply(f.ctx as never)
    await vi.waitFor(() => expect(f.rightTabs).toHaveBeenCalledTimes(2))
    expect(f.lateInject).toHaveBeenCalledWith(['sidebarRightTabs', 'slots', 'locale'], expect.any(Function))
    const kinds = f.rightTabs.mock.calls.map(([def]) => def.kind)
    expect(kinds).toEqual(['a2a-team-request', 'a2a-team-decisions'])
    const bodies = f.register.mock.calls.filter(([opts]) => opts.name === 'sidebar.right.pane.tab')
    expect(bodies.map(([opts]) => opts.key)).toEqual([
      '@nelsonlongxiang/dsh-open-a2a-net/team-request',
      '@nelsonlongxiang/dsh-open-a2a-net/team-decisions',
    ])
    expect(bodies.every(([, component]) => component === TeamRequestTab)).toBe(true)
  })

  it('keeps the sidebar seat unregistered when the host does not serve session nodes', async () => {
    const f = fakeContext(false)
    apply(f.ctx as never)
    await vi.waitFor(() => expect(f.rightTabs).toHaveBeenCalledTimes(2))
    expect(f.injectSlot).not.toHaveBeenCalledWith('sidebar.footer.action', expect.any(Function))
  })

  it('says at once, and then every ten seconds, which sessions this page holds open, and nothing when it holds none', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const f = fakeContext()
      const listeners = new Set<() => void>()
      // As the host's own service: what a page holds is read through the service itself.
      Object.assign(f.ctx.sessions, {
        held: { shown: { referenceCount: 2, retainedBy: { mainView: 1, sidebarView: 1 } }, before: { referenceCount: 1, retainedBy: { recentViews: 1 } }, listed: { referenceCount: 0, retainedBy: {} } } as Record<string, unknown>,
        list: { getSnapshot: () => ({ ids: ['listed', 'before', 'shown'] }), subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } } },
        retainInfo(this: { held: Record<string, unknown> }, id: string) { return { getSnapshot: () => this.held[id] } },
      })
      apply(f.ctx as never)
      await vi.waitFor(() => expect(f.effect).toHaveBeenCalledWith(expect.any(Function), 'a2a-net: sessions open in this page'))
      const said = () => vi.mocked(fetch).mock.calls.filter(([url]) => url === '/__dsh_a2a/open-in-page').map(([, init]) => JSON.parse(String(init?.body)))
      expect(said()).toEqual([{ sessions: ['shown'] }])
      vi.advanceTimersByTime(20_000)
      expect(said()).toEqual([{ sessions: ['shown'] }, { sessions: ['shown'] }, { sessions: ['shown'] }])
      // Another one is opened: it is said at once. The list changing for any other reason says nothing.
      const held = (f.ctx.sessions as unknown as { held: Record<string, unknown> }).held
      held.before = { referenceCount: 2, retainedBy: { mainView: 1, recentViews: 1 } }
      for (const listener of listeners) listener()
      expect(said().slice(3)).toEqual([{ sessions: ['before', 'shown'] }])
      held.shown = { referenceCount: 0, retainedBy: {} }
      for (const listener of listeners) listener()
      expect(said()).toHaveLength(4)
      held.before = held.shown
      vi.advanceTimersByTime(20_000)
      expect(said()).toHaveLength(4)
      // Leaving the page's plugin stops it.
      const at = f.effect.mock.calls.findIndex(([, label]) => label === 'a2a-net: sessions open in this page')
      ;(f.effect.mock.results[at]!.value as () => void)()
      expect(vi.getTimerCount()).toBe(0)
      expect(listeners.size).toBe(0)
    } finally { vi.useRealTimers() }
  })

  it('says nothing on a host whose pages do not tell what they hold', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const f = fakeContext()
      apply(f.ctx as never)
      await vi.waitFor(() => expect(f.effect).toHaveBeenCalledWith(expect.any(Function), 'a2a-net: sessions open in this page'))
      vi.advanceTimersByTime(20_000)
      expect(vi.mocked(fetch)).not.toHaveBeenCalledWith('/__dsh_a2a/open-in-page', expect.anything())
    } finally { vi.useRealTimers() }
  })
})
