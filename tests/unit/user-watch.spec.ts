// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { selfCheckIdle, watchState, watchChanges, watchIdleSweepNote, watchLine, type WatchEvent, type WatchState } from '../../src/superagent/idle-watch.ts'

const snapshot = () => ({ settings: { router: 'r', observers: ['observer'] },
  executor: { members: ['a', 'b', 'observer'], bindings: [{ member: 'a', ticketId: 't', assignmentId: 'as' }] },
  tickets: [{ id: 't', title: 'Current task', assignments: [{ id: 'as', report: { state: 'progress', summary: 'Waiting for an explicit result' } }] }],
  health: [{ code: 'session-orphan-stop', session: 'a', ticketId: 't', minutes: 5 }], memberTools: [{ session: 'a', name: 'Worker' }] })

describe('#924 read-only watch projection', () => {
  it('uses assignment-scoped canonical idle criteria, not idleAt or a report label', () => {
    const since = Date.parse('2026-11-20T08:00:00Z')
    const old = [{ kind: 'orphan', conclusion: 'orphan', deadline: null, at: '2026-11-20T07:00:00Z' }]
    expect(selfCheckIdle(old, since, since + 59 * 60_000, 60)).toBeUndefined()
    expect(selfCheckIdle(old, since, since + 60 * 60_000, 60)).toMatchObject({ code: 'session-no-selfcheck', minutes: 60 })
    expect(selfCheckIdle([{ kind: 'concluded', conclusion: 'waiting', deadline: 'unknown', at: '2026-11-20T08:01:00Z' }], since, since + 120 * 60_000, 60)).toBeUndefined()
  })

  it('first emits IDLE/FREE, excludes observers, and reports the actual assignment summary', () => {
    const events = watchChanges(new Map(), watchState(snapshot()))
    expect(events).toMatchObject([{ type: 'IDLE', member: 'a', ticket: 't', report: { state: 'progress', summary: 'Waiting for an explicit result' } }, { type: 'FREE', member: 'b' }])
    expect(events.some(e => e.member === 'observer')).toBe(false)
    expect(watchLine(events[0]!)).toContain('IDLE Worker (a) Current task 5 progress:')
  })

  it('minutes alone never repeats an incident; changed report is a real change', () => {
    const s = snapshot(), before = watchState(s)
    s.health[0]!.minutes = 90
    expect(watchChanges(before, watchState(s))).toEqual([])
    s.tickets[0]!.assignments[0]!.report.summary = 'New explicit evidence'
    expect(watchChanges(before, watchState(s))).toMatchObject([{ type: 'IDLE', member: 'a', report: { summary: 'New explicit evidence' } }])
  })

  it('watchChanges ignores a minutes-only snapshot change but emits a report-only change', () => {
    const idle: WatchEvent = {
      type: 'IDLE', member: 'a', name: 'Worker', ticket: 't', title: 'Current task',
      reason: 'session-no-selfcheck', minutes: 5,
      report: { state: 'progress', summary: 'Waiting for an explicit result' },
    }
    const before: WatchState = new Map([['a', { kind: 'idle', name: 'Worker', alerts: [{ assignmentId: 'as', event: idle }] }]])
    // Independent snapshots: all event and member fields are retained; only minutes changes.
    const later = structuredClone(idle)
    later.minutes = 90
    const minutesOnly: WatchState = new Map([['a', { ...before.get('a')!, alerts: [{ assignmentId: 'as', event: later }] }]])
    expect(watchChanges(before, minutesOnly)).toEqual([])

    // Keep minutes fixed for the second transition: report summary alone must still emit IDLE.
    const reported = structuredClone(later)
    reported.report!.summary = 'New explicit evidence'
    const reportOnly: WatchState = new Map([['a', { ...minutesOnly.get('a')!, alerts: [{ assignmentId: 'as', event: reported }] }]])
    expect(watchChanges(minutesOnly, reportOnly)).toEqual([reported])
  })

  it('emits BACK on recovery, FREE on release and BACK when a formerly free member holds work', () => {
    const s = snapshot(), idle = watchState(s)
    s.health = []
    const busy = watchState(s)
    expect(watchChanges(idle, busy)).toEqual([{ type: 'BACK', member: 'a', name: 'Worker' }])
    s.executor.bindings = []
    const free = watchState(s)
    expect(watchChanges(busy, free)).toEqual([{ type: 'FREE', member: 'a', name: 'Worker' }])
    s.executor.bindings = [{ member: 'a', ticketId: 't', assignmentId: 'as' }]
    expect(watchChanges(free, watchState(s))).toEqual([{ type: 'BACK', member: 'a', name: 'Worker' }])
  })

  it('a removed member is not a recovered member and a malformed read cannot imply FREE', () => {
    const s = snapshot(), before = watchState(s)
    s.executor.members = ['b', 'observer']
    expect(watchChanges(before, watchState(s))).toEqual([])
    for (const invalid of [{}, { ...s, health: undefined }, { ...s, error: 'private failure' }, { ...s, executor: { ...s.executor, bindings: [{ member: 'a', ticketId: 'missing', assignmentId: 'x' }] } }]) {
      expect(() => watchState(invalid)).toThrow('unsupported or incomplete')
    }
  })

  it('an ended ticket does not retain a stale worker binding', () => {
    const s = snapshot(), before = watchState(s)
    const ended = { ...s, tickets: s.tickets.map(t => ({ ...t, ended: { at: '2026-11-20T09:00:00Z', outcome: 'done' } })) }
    expect(watchChanges(before, watchState(ended))).toEqual([{ type: 'FREE', member: 'a', name: 'Worker' }])
  })

  it('focus filters IDLE titles only, without claiming an assigned member is FREE', () => {
    expect(watchChanges(new Map(), watchState(snapshot(), /does not match/))).toEqual([{ type: 'FREE', member: 'b' }])
    expect(watchChanges(new Map(), watchState(snapshot(), /Current/))[0]).toMatchObject({ type: 'IDLE', ticket: 't' })
  })

  it('cleans displayed names, titles and report text into single-line bounded output', () => {
    const s = snapshot()
    s.tickets[0]!.title = 'Task' + String.fromCharCode(10) + 'Name'
    s.tickets[0]!.assignments[0]!.report.summary = 'secret' + String.fromCharCode(13, 10) + 'next'
    const line = watchLine(watchChanges(new Map(), watchState(s))[0]!)
    expect(line).not.toContain(String.fromCharCode(10))
    expect(line).not.toContain(String.fromCharCode(13))
  })

  it('#924 S2-a: watchIdleSweepNote emits idle-sweep-off once when off and notifies only on off/on transitions', () => {
    const offSnapshot = snapshot()
    const firstOff = watchIdleSweepNote(offSnapshot, undefined)
    expect(firstOff).toMatchObject({ enabled: false, event: { type: 'NOTE', reason: 'idle-sweep-off' } })
    expect(watchLine(firstOff.event!)).toMatch(/^NOTE idle-sweep-off /)
    expect(watchIdleSweepNote(offSnapshot, firstOff.enabled)).toEqual({ enabled: false })

    // Non-boolean truthy value is treated as off (only strict === true enables idleSweep).
    expect(watchIdleSweepNote({ settings: { idleSweep: 'true' } }, undefined)).toMatchObject({ enabled: false, event: { type: 'NOTE', reason: 'idle-sweep-off' } })

    // Transition off -> on emits idle-sweep-on once, then stays silent while on.
    const onSnapshot = { ...offSnapshot, settings: { ...offSnapshot.settings, idleSweep: true } }
    const turnedOn = watchIdleSweepNote(onSnapshot, false)
    expect(turnedOn).toMatchObject({ enabled: true, event: { type: 'NOTE', reason: 'idle-sweep-on' } })
    expect(watchLine(turnedOn.event!)).toMatch(/^NOTE idle-sweep-on /)
    expect(watchIdleSweepNote(onSnapshot, turnedOn.enabled)).toEqual({ enabled: true })

    // Startup with idleSweep already on stays silent; flipping off later emits idle-sweep-off once.
    expect(watchIdleSweepNote(onSnapshot, undefined)).toEqual({ enabled: true })
    expect(watchIdleSweepNote(offSnapshot, true)).toMatchObject({ enabled: false, event: { type: 'NOTE', reason: 'idle-sweep-off' } })

    // The off note names the command that turns it on, and text mode prints it whole.
    expect(watchLine(firstOff.event!)).toContain(`--data '{"action":"settings","teamId":"<team-id>","settings":{"idleSweep":true}}'`)

    // On but unreadable is its own note, once; it clears back to idle-sweep-on. A host that sends no bit says nothing.
    const reading = (idleSweepReader: boolean) => ({ ...onSnapshot, executor: { ...onSnapshot.executor, idleSweepReader } })
    const unreadable = watchIdleSweepNote(reading(false), undefined)
    expect(unreadable).toMatchObject({ enabled: true, unreadable: true, event: { type: 'NOTE', reason: 'idle-sweep-unreadable' } })
    expect(watchLine(unreadable.event!)).toMatch(/^NOTE idle-sweep-unreadable .*no IDLE findings$/)
    expect(watchIdleSweepNote(reading(false), true, true)).toEqual({ enabled: true, unreadable: true })
    expect(watchIdleSweepNote(reading(false), true, false)).toMatchObject({ event: { reason: 'idle-sweep-unreadable' } })
    expect(watchIdleSweepNote(reading(true), true, true)).toMatchObject({ enabled: true, event: { reason: 'idle-sweep-on' } })
    expect(watchIdleSweepNote(reading(true), undefined)).toEqual({ enabled: true })
    expect(watchIdleSweepNote({ ...offSnapshot, executor: { idleSweepReader: false } }, undefined)).toMatchObject({ enabled: false, event: { reason: 'idle-sweep-off' } })

    // Invalid snapshot throws rather than emitting a spurious NOTE.
    expect(() => watchIdleSweepNote({}, undefined)).toThrow('unsupported or incomplete')
  })

  it('a real Host publishes the same predicate result and reading changes no ticket state', async () => {
    const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
    const { routeItem } = await import('../../src/superagent/host/tools.ts')
    const t0 = Date.parse('2026-11-20T08:00:00Z')
    let rows = [{ kind: 'orphan', conclusion: 'orphan', deadline: null as string | null, at: '2026-11-20T08:01:00Z' }]
    const h = new SuperagentHost({ home: mkdtempSync(join(tmpdir(), 'watch-host-')), logger: { info() {}, warn() {} },
      canvasTeam: () => ({ local: ['session-r', 'session-m'], remote: [] }), sessionLoaded: () => true,
      deliverToSession: () => true, interval: () => () => {}, memberTurn: () => ({ quiet: true, text: '' }), bootSettled: () => true,
      sessionName: (id: string) => id, now: () => new Date(t0).toISOString(), selfChecksOf: () => rows } as never)
    expect(h.saveSettings({ canvas: 'team', router: 'session-r', idleSweep: true }, () => true)).toMatchObject({ ok: true })
    h.start()
    try {
      const t = h.request('A real task') as { triggerId: string }; h.pass()
      const out = routeItem(h, { trigger_id: t.triggerId, kind: 'accept', title: 'Actual task', scope: 'bounded', reason: 'requested' })
      const id = out.ticket_id as string
      await vi.waitFor(() => expect(h.executor.bindingOf('session-m')?.ticketId).toBe(id))
      const original = JSON.stringify(h.store.tickets.get(id))
      const idle = watchState(h.state())
      expect(watchChanges(new Map(), idle)).toMatchObject([{ type: 'IDLE', reason: 'session-orphan-stop', ticket: id }])
      expect(h.health().find(p => p.session === 'session-m')?.code).toBe(selfCheckIdle(rows, t0, t0, 60)?.code)

      // Drive the CLI's NDJSON loop with snapshots published by the actual host.
      const { userWatch, watchOptions } = await import('../../cli/user-watch.mjs')
      const controller = new AbortController()
      const lines: string[] = []
      let polls = 0
      await userWatch(async () => {
        polls += 1
        if (polls === 3) {
          rows = [{ kind: 'concluded', conclusion: 'done', deadline: null, at: '2026-11-20T08:02:00Z' }]
        }
        if (polls === 5) controller.abort()
        return h.state()
      }, watchOptions('team'), true, (line: string) => lines.push(line), {
        signal: controller.signal,
        sleep: async () => {},
      })
      expect(lines.map(line => JSON.parse(line))).toEqual([
        expect.objectContaining({ type: 'IDLE', member: 'session-m', ticket: id, reason: 'session-orphan-stop' }),
        { type: 'BACK', member: 'session-m' },
      ])
      expect(JSON.stringify(h.store.tickets.get(id))).toBe(original)
    } finally { await h.stop() }
  })
})
