// @vitest-environment jsdom
/**
 * A2aControl behavior (panel-slim shape): the panel is the recent network
 * activity feed — in-flight routes, owed receipts, and the routing ring —
 * plus the stage links that navigate to the planning view where session
 * and team management now live (docs/design/panel-activity-feed.md).
 * Covers: popover toggle + outside close, the version badge, unread badge
 * for inbound activity while closed, feed polling and failure quietness,
 * the stale-wait dimming, the fail text mark, and the empty state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { A2aControlProps } from '../../src/client/A2aControl.tsx'
import { A2aControl } from '../../src/client/A2aControl.tsx'
import { en } from '../../src/client/locales.ts'

const t: A2aControlProps['t'] = key => (en as Record<string, string>)[key] ?? key

const openSession = vi.fn<(id: string) => void>()

// The slim control no longer reads the sessions hook; the stubs keep the
// runtime seat shape satisfied without anything to read.
const useSessionsStub = (<S,>(sel: (s: { byId: Record<string, { displayTitle?: string }> }) => S): S =>
  sel({ byId: {} })) as A2aControlProps['useSessions']
const neverHook = (() => { throw new Error('control must not read global hooks') }) as never

interface SlimSessionRow {
  readonly id: string
  readonly team: string
}

let stateSessions: SlimSessionRow[] = []
let stateInFlight: { team: string; peer: string; startedAt: number }[] = []
let stateTasks: { taskId: string; team: string; peer: string; startedAt: number; status: string; direction?: 'outbound' | 'inbound' }[] = []
let stateActivity: { ts: number; dir: 'in' | 'out'; team: string; peer: string; ok: boolean }[] = []
let stateVersion: string | undefined
let stateHasCanvas = false
let stateOk = true
const fetchMock = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>()

function jsonResponse(body: unknown, ok = true): Promise<Response> {
  return Promise.resolve({ ok, status: ok ? 200 : 404, json: async () => body } as Response)
}

function mountControl({ wide = true }: { wide?: boolean } = {}) {
  return render(<A2aControl wide={wide} t={t} useSessions={useSessionsStub} useWorkspaces={neverHook} openSession={openSession} />)
}

describe('A2aControl (activity feed)', () => {
  beforeEach(() => {
    stateSessions = [{ id: 'agent-1', team: 'dsh/agent-1' }]
    stateInFlight = []
    stateTasks = []
    stateActivity = []
    stateVersion = undefined
    stateHasCanvas = false
    stateOk = true
    openSession.mockReset()
    fetchMock.mockReset()
    fetchMock.mockImplementation(((input: string, init?: RequestInit) => {
      if (init?.method === 'POST') return jsonResponse({ id: 'agent-1' })
      return stateOk
        ? jsonResponse({
          nodes: true,
          ...(stateVersion === undefined ? {} : { version: stateVersion }),
          sessions: stateSessions,
          activity: stateActivity,
          inFlight: stateInFlight,
          tasks: stateTasks,
          ...(stateHasCanvas ? { canvas: { teams: [] } } : {}),
        })
        : jsonResponse({ error: 'gone' }, false)
    }))
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    cleanup()
  })

  const openPopover = (): void => {
    fireEvent.click(screen.getByRole('button', { name: 'A2A network' }))
  }

  it('shows the plugin version badge when the state route reports one', async () => {
    stateVersion = '0.5.4'
    mountControl()
    openPopover()
    expect(await screen.findByText('v0.5.4')).toBeTruthy()
  })

  it('omits the version badge when the state route omits the field', async () => {
    mountControl()
    openPopover()
    expect(await screen.findByText('A2A network activity')).toBeTruthy()
    expect(screen.queryByText(/^v[0-9]/)).toBeNull()
  })

  it('lists tasks owed a receipt with their wait age', async () => {
    stateTasks = [
      { taskId: 'direct-aa', team: 'dsh/agent-1', peer: 'local', startedAt: Date.now() - 65_000, status: 'pending' },
      { taskId: 'direct-bb', team: 'team-x', peer: 'http://192.168.1.4:41243', startedAt: Date.now() - 3_600_000, status: 'pending' },
    ]
    mountControl()
    openPopover()
    expect(await screen.findByText('Owed receipts')).toBeTruthy()
    expect(screen.getByText('dsh/agent-1')).toBeTruthy()
    expect(screen.getByText('team-x')).toBeTruthy()
    expect(screen.getByText('1m')).toBeTruthy()
    expect(screen.getByText('1h')).toBeTruthy()
  })

  it('hides the owed-receipts block when no task is pending', async () => {
    mountControl()
    openPopover()
    expect(await screen.findByText('Recent activity')).toBeTruthy()
    expect(screen.queryByText('Owed receipts')).toBeNull()
  })

  it('toggles the popover, shows the feed, and closes on outside pointerdown', async () => {
    stateActivity = [{ ts: Date.now(), dir: 'out', team: 'dsh/agent-1', peer: 'http://10.0.0.2:13080', ok: true }]
    mountControl()
    openPopover()
    expect(await screen.findByText('dsh/agent-1')).toBeTruthy()
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('polls the feed while the popover stays open', async () => {
    vi.useFakeTimers()
    try {
      mountControl()
      openPopover()
      await act(async () => { await Promise.resolve() })
      const baseline = fetchMock.mock.calls.length
      await act(async () => { vi.advanceTimersByTime(2_100) })
      expect(fetchMock.mock.calls.length).toBeGreaterThan(baseline)
      fireEvent.pointerDown(document.body)
      const closed = fetchMock.mock.calls.length
      await act(async () => { vi.advanceTimersByTime(9_900) })
      expect(fetchMock.mock.calls.length).toBe(closed)
      await act(async () => { vi.advanceTimersByTime(100) })
      expect(fetchMock.mock.calls.length).toBe(closed + 1) // for the badge on the button
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the last listing when a refresh fails', async () => {
    stateActivity = [{ ts: Date.now(), dir: 'out', team: 'dsh/agent-1', peer: '', ok: true }]
    mountControl()
    openPopover()
    expect(await screen.findByText('dsh/agent-1')).toBeTruthy()
    stateOk = false
    const before = fetchMock.mock.calls.length
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(fetchMock.mock.calls.length).toBe(before + 1)
    expect(screen.queryByText('dsh/agent-1')).toBeTruthy()
  })

  it('dims an in-flight row whose reply wait is stale', async () => {
    stateInFlight = [{ team: 'dsh/agent-1', peer: 'http://10.0.0.2:13080', startedAt: Date.now() - 200_000 }]
    mountControl()
    openPopover()
    const row = await screen.findByText('dsh/agent-1')
    const staleRow = row.closest('[class*="inFlightRow"]')
    expect(staleRow?.className).toMatch(/inFlightStale/)
  })

  it('renders the routing activity ring with direction, peer host, and fail mark', async () => {
    stateActivity = [
      { ts: Date.now(), dir: 'in', team: 'dsh/agent-1', peer: 'http://10.0.0.2:13080', ok: true },
      { ts: Date.now() - 1_000, dir: 'out', team: 'team-x', peer: 'http://192.168.1.4:41243', ok: false },
    ]
    mountControl()
    openPopover()
    expect(await screen.findByText('team-x')).toBeTruthy()
    expect(screen.getByText('192.168.1.4:41243')).toBeTruthy()
    expect(screen.getByLabelText('failed')).toBeTruthy()
    expect(screen.getByLabelText('inbound')).toBeTruthy()
  })

  it('opens the session when an activity row matches a session team', async () => {
    stateActivity = [{ ts: Date.now(), dir: 'out', team: 'dsh/agent-1', peer: '', ok: true }]
    mountControl()
    openPopover()
    const rowEl = await screen.findByText('dsh/agent-1')
    fireEvent.click(rowEl.closest('[data-jump]')!)
    expect(openSession).toHaveBeenCalledWith('agent-1')
  })

  it('shows the empty state with planning-view guidance when no routes exist', async () => {
    mountControl()
    openPopover()
    expect(await screen.findByText(/No network activity yet/)).toBeTruthy()
  })

  it('shows an unread badge for inbound activity that arrived while closed', async () => {
    stateActivity = [
      { ts: Date.now(), dir: 'in', team: 'dsh/agent-1', peer: '', ok: true },
      { ts: Date.now() - 1_000, dir: 'in', team: 'team-x', peer: '', ok: true },
    ]
    mountControl()
    expect(await screen.findByLabelText('2')).toBeTruthy()
  })

  it('counts what came after the panel was last open, also when the host has as many lines as it keeps', async () => {
    const lines = (first: number, dir: 'in' | 'out' = 'in') => Array.from({ length: 20 }, (_, n) => ({ ts: first + n, dir, team: `team-${String(first + n)}`, peer: '', ok: true }))
    const read = async () => { await act(async () => { fireEvent(document, new Event('visibilitychange')) }) }
    stateActivity = lines(1_000)
    mountControl()
    const trigger = screen.getByRole('button', { name: 'A2A network' }), unread = () => trigger.querySelector('[aria-label]')?.textContent ?? ''
    await waitFor(() => { expect(unread()).toBe('9+') })
    fireEvent.click(trigger); await screen.findByRole('dialog')
    expect(unread()).toBe('')
    const changes: MutationRecord[] = []
    new MutationObserver(rows => { changes.push(...rows) }).observe(trigger, { childList: true, subtree: true })
    stateActivity = lines(1_005); await read()
    await screen.findByText('team-1024')
    expect(changes).toEqual([]) // not even for a moment: the panel shows them
    fireEvent.click(trigger)
    expect([screen.queryByRole('dialog'), unread()]).toEqual([null, '']) // it was seen
    stateActivity = lines(1_008); await read()
    await waitFor(() => { expect(unread()).toBe('3') })
    stateActivity = lines(1_030, 'out'); await read()
    await waitFor(() => { expect(unread()).toBe('') })
  })

  it('links the A2A workbench from the panel header', async () => {
    mountControl()
    openPopover()
    const link = await screen.findByTitle('Open workbench')
    expect(link.getAttribute('href')).toBe('/__dsh_a2a_nexus/')
  })

  it('keeps a single workbench entry point even while the canvas face is up', async () => {
    stateHasCanvas = true
    mountControl()
    openPopover()
    const link = await screen.findByTitle('Open workbench')
    expect(link.getAttribute('href')).toBe('/__dsh_a2a_nexus/')
    expect(screen.queryByTitle('Open planning board')).toBeNull()
    expect(document.querySelectorAll('a[href^="/__dsh_a2a_nexus/"]').length).toBe(1)
  })

  it('no longer renders session management sections (migrated to the planning view)', async () => {
    stateTasks = [{ taskId: 'direct-aa', team: 'dsh/agent-1', peer: 'local', startedAt: Date.now(), status: 'pending' }]
    mountControl()
    openPopover()
    await screen.findByText('Recent activity')
    expect(screen.queryByText('Peers')).toBeNull()
    expect(screen.queryByPlaceholderText(/Search sessions/)).toBeNull()
    expect(screen.queryByText('Canvas teams')).toBeNull()
  })

  it('supports keyboard jump (Enter / Space) on jumpable activity rows and closes the popover on Escape', async () => {
    stateActivity = [{ ts: Date.now(), dir: 'in', team: 'dsh/agent-1', peer: '', ok: true }]
    mountControl()
    const trigger = screen.getByRole('button', { name: 'A2A network' })
    fireEvent.click(trigger)
    const rowText = await screen.findByText('dsh/agent-1')
    const jumpRow = rowText.closest('[role="button"]') as HTMLElement
    expect(jumpRow).not.toBeNull()
    expect(jumpRow.tabIndex).toBe(0)
    fireEvent.keyDown(jumpRow, { key: 'Enter' })
    fireEvent.keyDown(jumpRow, { key: ' ' })
    expect(openSession).toHaveBeenCalledTimes(2)
    expect(openSession).toHaveBeenCalledWith('agent-1')

    // Opening it put the focus into the host's own box: there Escape drops a word being typed, or stops a reply.
    const box = document.body.appendChild(document.createElement('textarea'))
    box.focus()
    expect(fireEvent.keyDown(box, { key: 'Escape' })).toBe(true)
    expect(screen.queryByRole('dialog')).not.toBeNull()
    expect(document.activeElement).toBe(box)
    box.remove()

    expect(fireEvent.keyDown(jumpRow, { key: 'Escape' })).toBe(false)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(fireEvent.keyDown(trigger, { key: 'Escape' })).toBe(true) // shut, it leaves the key alone
  })

  it('recomputes the fixed popover anchor on window resize while open', async () => {
    const origW = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { value: 1024, configurable: true })
    try {
      mountControl()
      const trigger = screen.getByRole('button', { name: 'A2A network' })
      const wrapEl = trigger.parentElement!
      vi.spyOn(wrapEl, 'getBoundingClientRect').mockReturnValue({
        top: 600, bottom: 628, left: 400, right: 480, width: 80, height: 28, x: 400, y: 600, toJSON: () => ({}),
      })
      fireEvent.click(trigger)
      const dialog = await screen.findByRole('dialog')
      expect(dialog.style.left).toBe('400px')

      Object.defineProperty(window, 'innerWidth', { value: 360, configurable: true })
      fireEvent(window, new Event('resize'))
      await waitFor(() => {
        expect(parseFloat(dialog.style.left)).toBeLessThanOrEqual(24)
        expect(parseFloat(dialog.style.left)).toBeGreaterThanOrEqual(8)
      })
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: origW, configurable: true })
    }
  })

  it('follows its button when the side bar folds under it', async () => {
    const page = mountControl(), trigger = screen.getByRole('button', { name: 'A2A network' })
    const at = vi.spyOn(trigger.parentElement!, 'getBoundingClientRect')
    const box = (left: number) => at.mockReturnValue({ top: 600, bottom: 628, left, right: left + 80, width: 80, height: 28, x: left, y: 600, toJSON: () => ({}) })
    box(200); fireEvent.click(trigger)
    const dialog = await screen.findByRole('dialog')
    expect(dialog.style.left).toBe('200px')
    box(12); page.rerender(<A2aControl wide={false} t={t} useSessions={useSessionsStub} useWorkspaces={neverHook} openSession={openSession} />)
    expect(screen.getByRole('dialog').style.left).toBe('12px')
  })

  it('cancels unsettled outbound tasks and displays removed / steered / unreachable / already-terminal / unknown outcomes on the row', async () => {
    stateTasks = [
      { taskId: 'task-rem', team: 'team-rem', peer: 'local', startedAt: Date.now() - 10_000, status: 'pending', direction: 'outbound' },
      { taskId: 'task-str', team: 'team-str', peer: 'http://198.51.100.2:41243', startedAt: Date.now() - 20_000, status: 'pending', direction: 'outbound' },
      { taskId: 'task-unr', team: 'team-unr', peer: 'http://198.51.100.3:41243', startedAt: Date.now() - 30_000, status: 'pending', direction: 'outbound' },
      { taskId: 'task-trm', team: 'team-trm', peer: 'http://198.51.100.4:41243', startedAt: Date.now() - 35_000, status: 'pending', direction: 'outbound' },
      { taskId: 'task-unk', team: 'team-unk', peer: 'http://198.51.100.5:41243', startedAt: Date.now() - 40_000, status: 'pending', direction: 'outbound' },
      { taskId: 'task-inb', team: 'team-inb', peer: 'local', startedAt: Date.now() - 5_000, status: 'pending', direction: 'inbound' },
    ]
    const cancelCalls: string[] = []
    fetchMock.mockImplementation((input: string, init?: RequestInit) => {
      if (input === '/__dsh_a2a/tasks/cancel' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { task_id: string }
        cancelCalls.push(body.task_id)
        stateTasks = stateTasks.filter(row => row.taskId !== body.task_id)
        if (body.task_id === 'task-rem') return jsonResponse({ outcome: 'cleared', removed: true, steered: false })
        if (body.task_id === 'task-str') return jsonResponse({ outcome: 'cleared', removed: false, steered: true })
        if (body.task_id === 'task-trm') return jsonResponse({ outcome: 'already-terminal', removed: false, steered: false })
        if (body.task_id === 'task-unk') return jsonResponse({ outcome: 'unknown', removed: false, steered: false })
        return jsonResponse({ outcome: 'cleared', removed: false, steered: false, unreachable: true })
      }
      return jsonResponse({
        nodes: true,
        sessions: stateSessions,
        activity: stateActivity,
        inFlight: stateInFlight,
        tasks: stateTasks,
      })
    })

    mountControl()
    openPopover()
    expect(await screen.findByText('team-rem')).toBeTruthy()
    // Inbound task row has no Cancel button
    expect(screen.queryByRole('button', { name: 'Cancel team-inb' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel team-rem' }))
    expect(await screen.findByText('Removed before read')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel team-str' }))
    expect(await screen.findByText('Already running; stop sent')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel team-unr' }))
    expect(await screen.findByText('Peer unreachable')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel team-trm' }))
    expect(await screen.findByText('Already settled')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel team-unk' }))
    await waitFor(() => expect(screen.getAllByText('Already settled')).toHaveLength(2))

    expect(cancelCalls).toEqual(['task-rem', 'task-str', 'task-unr', 'task-trm', 'task-unk'])
  })

  // 0.6.10: the click-to-reach receive face (0.6.7 BroadcastChannel, 0.6.8
  // ?dsh-a2a-open deep link) is removed by ruling — 禁止任何跳转，全部使用
  // 响应式布局. The workbench's inline 快派 form is the only cross-surface
  // reach primitive; this panel keeps its native FeedRow openSession (an
  // in-place conversation switch inside the GUI, no navigation).
})
