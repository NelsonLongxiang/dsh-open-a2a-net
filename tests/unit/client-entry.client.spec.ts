// @vitest-environment jsdom
/** Browser entry wiring against a fake Cordis context (PR #1451 review). */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { A2aControl } from '../../src/client/A2aControl.tsx'
import { TeamRequestTab } from '../../src/client/TeamRequestTab.tsx'
import { apply, inject } from '../../src/client/index.ts'

const SESSION_ID = 'agent-1' as never

function fakeContext(nodes = true) {
  const open = vi.fn()
  const register = vi.fn(() => () => {})
  const injectSlot = vi.fn((_name: string, build: () => () => void) => build())
  const rightTabs = vi.fn(() => () => {})
  const effect = vi.fn((run: () => () => void) => run())
  const lateInject = vi.fn((_services: string[], run: (scope: unknown) => void) => {
    run({
      sidebarRightTabs: { register: rightTabs },
      slots: { inject: injectSlot, register },
      locale: { bind: () => (key: string) => key },
      effect,
    })
  })
  const localeRegister = vi.fn()
  const ctx = {
    locale: { register: localeRegister },
    effect,
    inject: lateInject,
    slots: { inject: injectSlot, register },
    sessions: { open },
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
  it('registers dictionaries, the sidebar seat, and forwards openSession to the sessions service', async () => {
    const f = fakeContext()
    apply(f.ctx as never)
    expect(inject).toEqual(['slots', 'sessions', 'locale'])
    expect(f.localeRegister).toHaveBeenCalledWith('a2aNet', expect.objectContaining({ zh: expect.any(Object), en: expect.any(Object) }))
    await vi.waitFor(() => expect(f.injectSlot).toHaveBeenCalledWith('sidebar.footer.action', expect.any(Function)))
    const [options, component] = f.register.mock.calls.find(([opts]) => opts.name === 'sidebar.footer.action') ?? []
    expect(component).toBe(A2aControl)
    expect(options).toMatchObject({ name: 'sidebar.footer.action', id: 'a2a', order: 10, locale: 'a2aNet' })
    options.inject().openSession(SESSION_ID)
    expect(f.open).toHaveBeenCalledWith(SESSION_ID)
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
})
