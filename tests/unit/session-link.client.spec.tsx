// @vitest-environment jsdom
/** `#a2a-session=<id>` in the address of the host's page opens that session, or says why it cannot be opened. */
import { createElement, type ComponentType } from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { en, zh } from '../../src/client/locales.ts'
import { registerSessionLink } from '../../src/client/session-link.tsx'

/** A list as the host's page keeps it. */
const list = <T,>(value: T) => {
  const listeners = new Set<() => void>()
  return { listeners, getSnapshot: () => value, subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }, set: (next: T) => { value = next; for (const listener of [...listeners]) listener() } }
}
type Sessions = { phase: string; ids: string[] }
type Workspaces = { phase: string; state?: string; archivedSessionIds: string[] }
const HERE: Sessions = { phase: 'ready', ids: ['session-0123456789abcdef', 'import-550e8400-e29b-41d4-a716-446655440000', 'session-aaaa111122223333'] }
const SHELVED: Workspaces = { phase: 'ready', state: 'ok', archivedSessionIds: ['session-aaaa111122223333'] }
/** The host's page with this part of ours on it, and the session it was left on. */
function page(sessions: Sessions = HERE, workspaces: Workspaces = SHELVED, leftOn?: string) {
  const shown: Array<{ options: { name: string; locale: string }; component: ComponentType<{ t: (key: string) => string }> }> = [], stops: Array<() => void> = []
  const services = {
    uiWorkspace: { openSession: vi.fn() }, sessions: { list: list(sessions) }, workspaces: { list: list(workspaces) }, locale: {},
    slots: { inject: (_name: string, build: () => () => void) => build(), register: (options: never, component: never) => { const one = { options, component }; shown.push(one); return () => { shown.splice(shown.indexOf(one), 1) } } },
  }
  let main: string | undefined
  services.uiWorkspace.openSession.mockImplementation((id: string) => { main = id })
  // The page puts it back once it has its lists, and tells whoever listens to them before it is there.
  if (leftOn !== undefined) { const undo = services.sessions.list.subscribe(() => { undo(); services.sessions.list.set({ ...services.sessions.list.getSnapshot() }); main = leftOn }) }
  const scope = { ...services, effect: (run: () => () => void) => { stops.push(run()) } }
  registerSessionLink({ inject: (names: string[], run: (scope: unknown) => void) => { if (names.every(name => name in services)) run(scope) } } as never, 'a2aNet')
  /** What the page says at its top, in one of its languages. */
  const says = (words: Record<string, string> = zh): string | undefined => { cleanup(); for (const { component } of shown) render(createElement(component, { t: key => words[key]! })); return screen.queryByRole('alert')?.textContent ?? undefined }
  return { ...services, open: services.uiWorkspace.openSession, main: () => main, shown, says, stop: () => { for (const stop of stops) stop() } }
}
const go = (address: string, state: unknown = null): void => { window.history.replaceState(state, '', address) }
const here = (): string => window.location.pathname + window.location.search + window.location.hash
const comes = async (): Promise<void> => { window.dispatchEvent(new HashChangeEvent('hashchange')); await Promise.resolve() }
beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { cleanup(); vi.useRealTimers(); go('/') })

it('opens the session the address names, and takes nothing but that out of the address', async () => {
  go('/app?x=1#a2a-session=session-0123456789abcdef', { kept: 1 })
  const { open, says, stop } = page(); await Promise.resolve()
  expect(open.mock.calls).toEqual([['session-0123456789abcdef']]); expect(here()).toBe('/app?x=1'); expect(window.history.state).toEqual({ kept: 1 }); expect(says()).toBeUndefined()
  // A page that is open already: another link, and the same one once more.
  for (const id of ['import-550e8400-e29b-41d4-a716-446655440000', 'import-550e8400-e29b-41d4-a716-446655440000']) { go(`/app#a2a-session=${id}`); await comes(); expect(open).toHaveBeenLastCalledWith(id) }
  expect(open).toHaveBeenCalledTimes(3)
  stop(); go('/app#a2a-session=session-0123456789abcdef'); await comes(); expect(open).toHaveBeenCalledTimes(3)
})

it('shows that session, not the one the page was left on and puts back at the same moment', async () => {
  go('/#a2a-session=session-0123456789abcdef')
  const { open, sessions, main, stop } = page({ phase: 'pending', ids: [] }, SHELVED, 'session-ffffffffffffffff')
  sessions.list.set(HERE); await Promise.resolve()
  expect(open.mock.calls).toEqual([['session-0123456789abcdef']]); expect(main()).toBe('session-0123456789abcdef')
  stop()
})

it.each(['sessions', 'workspaces'] as const)('waits until the page knows its sessions and which of them are archived, when the %s come last', async last => {
  go('/#a2a-session=session-0123456789abcdef')
  const { open, sessions, workspaces, says, stop } = page({ phase: 'pending', ids: [] }, { phase: 'pending', archivedSessionIds: [] })
  if (last === 'sessions') workspaces.list.set(SHELVED)
  else { sessions.list.set(HERE); workspaces.list.set({ phase: 'ready', state: 'error', archivedSessionIds: [] }) }
  await Promise.resolve()
  expect(open).not.toHaveBeenCalled(); expect(says()).toBeUndefined(); expect(here()).toBe('/#a2a-session=session-0123456789abcdef')
  if (last === 'sessions') sessions.list.set(HERE)
  else workspaces.list.set(SHELVED)
  await Promise.resolve()
  expect(open.mock.calls).toEqual([['session-0123456789abcdef']]); expect(here()).toBe('/')
  sessions.list.set({ ...HERE }); await Promise.resolve(); expect(open).toHaveBeenCalledTimes(1)
  stop(); expect(sessions.list.listeners.size + workspaces.list.listeners.size).toBe(0)
})

it('says of one that is archived or not there that it is, for a few seconds, and opens nothing', async () => {
  for (const [id, words] of [['session-aaaa111122223333', 'link.archived'], ['session-eeeeffff11112222', 'link.missing']] as const) {
    go(`/#a2a-session=${id}`)
    const { open, shown, says, stop } = page(); await Promise.resolve()
    expect(shown[0]!.options).toMatchObject({ name: 'shell.overlay', locale: 'a2aNet' }); expect(says(en)).toBe(en[words]); expect(says()).toBe(zh[words]); expect(open).not.toHaveBeenCalled(); expect(here()).toBe('/')
    act(() => { vi.advanceTimersByTime(5_000) }); expect(shown).toEqual([])
    // The next link takes the place of what was said of the last; when this part of ours goes, that goes too.
    go(`/#a2a-session=${id}`); await comes(); await comes(); expect(shown).toHaveLength(1); go('/#a2a-session=session-0123456789abcdef'); await comes(); expect(shown).toEqual([]); expect(open).toHaveBeenCalledTimes(1)
    go(`/#a2a-session=${id}`); await comes(); expect(shown).toHaveLength(1); stop(); expect(shown).toEqual([])
  }
})

it('leaves every other address as it is', async () => {
  const { open, shown, stop } = page()
  for (const address of ['/', '/#other', '/#a2a-session=', '/#a2a-session=a/b', `/#a2a-session=${'a'.repeat(129)}`, '/#x=1&a2a-session=session-0123456789abcdef', '/#x#a2a-session=session-0123456789abcdef', '/?a2a-session=session-0123456789abcdef']) {
    go(address); await comes(); expect(here()).toBe(address); expect(open).not.toHaveBeenCalled(); expect(shown).toEqual([])
  }
  stop()
})
