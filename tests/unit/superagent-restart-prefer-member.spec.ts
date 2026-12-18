// @vitest-environment node
/**
 * #1268: after a host restart, re-dispatching a ticket whose running assignment was interrupted (`hostRestarted`)
 * must prefer its original member (or its `move-seat` replacement session), queue on that member (`member-busy`)
 * when busy instead of reassigning to an idle peer, fall back only when the member left / is excluded / was
 * explicitly reassigned, and accept reports from the original member (without `run`, with the pre-restart `run`,
 * while the new assignment is running or still pending) without raising `superagent-wrong-id`.
 */
import { cleanupBeforeTempDirs, mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

async function boot(options: { members?: () => string[]; home?: string; deliver?: (id: string, text: string) => boolean; accepting?: (id: string) => boolean } = {}) {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  const home = options.home ?? mkdtempSync(join(tmpdir(), 'sa-restart-prefer-'))
  const sent: Array<[string, string]> = []
  let poolRef = options.members ?? (() => ['session-a', 'session-b'])
  const deps = {
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', ...poolRef()], remote: [] } : undefined,
    home,
    memberAccepting: options.accepting,
    logger: { info: () => {}, warn: () => {} },
    deliverToSession: (id: string, text: string) => {
      sent.push([id, text])
      return options.deliver ? options.deliver(id, text) : true
    },
    interval: () => () => {},
    memberTurn: () => ({ quiet: true, text: '' }),
    sessionName: (id: string) => id,
    sessionLoaded: () => true,
  }
  const h = new SuperagentHost(deps as never)
  cleanupBeforeTempDirs(() => h.stop())
  if (options.home === undefined) {
    expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true)).toMatchObject({ ok: true })
  }
  h.start()

  const accept = (text: string, member?: string, host: typeof h = h): string => {
    const asked = host.request(text) as { triggerId: string }
    host.pass()
    const out = routeItem(host, {
      trigger_id: asked.triggerId,
      kind: 'accept',
      title: text,
      scope: text,
      reason: 'r',
      ...(member !== undefined ? { member } : {}),
    } as never) as { ok: true; ticket_id: string }
    expect(out.ok).toBe(true)
    return out.ticket_id
  }

  const startFresh = (overrides: { members?: () => string[]; deliver?: (id: string, text: string) => boolean } = {}) => {
    if (overrides.members) poolRef = overrides.members
    const nextDeps = overrides.deliver
      ? { ...deps, deliverToSession: (id: string, text: string) => { sent.push([id, text]); return overrides.deliver!(id, text) } }
      : deps
    const next = new SuperagentHost(nextDeps as never)
    cleanupBeforeTempDirs(() => next.stop())
    next.start()
    return next
  }

  const restart = async (host: typeof h, overrides?: { members?: () => string[]; deliver?: (id: string, text: string) => boolean }) => {
    await host.stop()
    return startFresh(overrides)
  }

  const wrongIdRefusals = (host: typeof h): number =>
    ((host.state() as { refusals?: { counts?: Record<string, number> } }).refusals?.counts?.['superagent-wrong-id']) ?? 0

  return { h, home, sent, accept, startFresh, restart, wrongIdRefusals }
}

describe('#1268 restart recovery prefers original member and accepts pre-restart reports', () => {
  it('#1472 resumes a previously assigned ticket after restart, carrying only admissible queued inputs', async () => {
    let accepting = true
    const m = await boot({ members: () => ['session-a'], accepting: () => accepting })
    const ticket = m.accept('Existing ticket')
    await vi.waitFor(() => expect(m.h.store.tickets.get(ticket)!.assignments.at(-1)?.state).toBe('running'))
    accepting = false
    // Pause delivery to persist both kinds of input in the queue across the restart.
    expect(m.h.saveSettings({ paused: true }, () => true)).toMatchObject({ ok: true })
    m.h.noteAs(ticket, 'ordinary router note', 'router')
    expect(m.h.answer(ticket, 'confirmed owner note')).toMatchObject({ ok: true })
    expect(m.h.answer(ticket, 'confirmed delegate note', undefined, undefined, undefined, { name: 'ops' })).toMatchObject({ ok: true })
    await m.h.stop()
    const before = m.sent.length
    const h2 = m.startFresh()
    expect(h2.saveSettings({ paused: false }, () => true)).toMatchObject({ ok: true })
    await vi.waitFor(() => {
      expect(h2.store.tickets.get(ticket)!.assignments.map(a => a.state)).toEqual(['ended', 'running'])
      expect(h2.executor.bindingOf('session-a')?.ticketId).toBe(ticket)
    })
    const cards = m.sent.slice(before).filter(([id]) => id === 'session-a').map(([, text]) => text).join('\n')
    expect(cards).toContain('confirmed owner note')
    expect(cards).toContain('confirmed delegate note')
    expect(cards).not.toContain('ordinary router note')
    const after = h2.store.tickets.get(ticket)!
    const held = after.inputs.find(i => i.kind === 'note' && i.text === 'ordinary router note')!
    expect(after.undelivered).toContain(held.id)
    expect(after.delivery).toBeUndefined()
    await h2.stop()
  })

  it('re-dispatches a hostRestarted ticket to its original member even when an earlier peer is idle and ticketMembers was missing', async () => {
    let pool = ['session-a', 'session-b']
    const m = await boot({ members: () => pool })
    // Dispatch T1 onto session-a, then T2 onto session-b (un-designated), then finish T1 so session-a is idle.
    const t1 = m.accept('占住甲')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')?.ticketId).toBe(t1) })
    const t2 = m.accept('乙上的进行中单')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-b')?.ticketId).toBe(t2) })
    expect(m.h.report('session-a', { state: 'ready', summary: '甲先结束' }, t1)).toMatchObject({ ok: true })
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')).toBeUndefined() })
    await m.h.stop()

    // Even if ticketMembers was stripped from executor.json (legacy state), binding.member remembers session-b.
    const execPath = join(m.home, 'superagent', 'executor.json')
    const raw = JSON.parse(readFileSync(execPath, 'utf8')) as Record<string, unknown>
    raw.ticketMembers = {}
    writeFileSync(execPath, JSON.stringify(raw))

    // session-a is first in pool and completely idle; T2 must still return to session-b.
    const h2 = m.startFresh()
    await vi.waitFor(() => {
      expect(h2.store.tickets.get(t2)!.assignments.map(a => a.state)).toEqual(['ended', 'running'])
      expect(h2.executor.bindingFor('session-b', t2)).toBeDefined()
    })
    expect(h2.store.tickets.get(t2)!.assignments[0]!.endedReason).toBe('hostRestarted')
    expect(h2.executor.bindingOf('session-a')).toBeUndefined()
    await h2.stop()
  })

  it('keeps an un-designated priority ticket from stealing the original member when another idle peer is free', async () => {
    const m = await boot({ members: () => ['session-a', 'session-b'] })
    const t1 = m.accept('甲上的在途单')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')?.ticketId).toBe(t1) })
    const t2 = m.accept('乙上的占槽单')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-b')?.ticketId).toBe(t2) })
    // Queue a third un-designated ticket and promote it to priority while both slots are full.
    const t3 = m.accept('加急未指名新单')
    await vi.waitFor(() => { expect(m.h.executor.queued().some(q => q.ticketId === t3)).toBe(true) })
    expect(m.h.scheduleTicket({ ticketId: t3, priority: 'priority', reason: 'urgent', actor: 'owner' })).toMatchObject({ ok: true })
    // Finish t2 on session-b right before stop, leaving t1 running on session-a and t3 pending (paused before stop so t3 stays pending).
    expect(m.h.saveSettings({ canvas: 'team', router: 'session-r', paused: true }, () => true)).toMatchObject({ ok: true })
    expect(m.h.report('session-b', { state: 'ready', summary: '乙结束' }, t2)).toMatchObject({ ok: true })
    await m.h.stop()

    // Unpause in settings.json before restart so both t1 (restarted on session-a) and t3 (priority un-designated) launch together.
    const settingsPath = join(m.home, 'superagent', 'settings.json')
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
    settings.paused = false
    writeFileSync(settingsPath, JSON.stringify(settings))

    const h2 = m.startFresh()
    await vi.waitFor(() => {
      expect(h2.executor.bindingFor('session-a', t1)).toBeDefined()
      expect(h2.executor.bindingFor('session-b', t3)).toBeDefined()
    })
    await h2.stop()
  })

  it('queues in member-busy on the original member when busy after restart instead of giving it to an idle peer', async () => {
    const m = await boot({ members: () => ['session-a', 'session-b'] })
    // Park t0 on session-a (settled waiting) so after restart a fresh note on t0 will wake t0 onto session-a first.
    const t0 = m.accept('甲上的停泊单')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')?.ticketId).toBe(t0) })
    m.h.memberIdle('session-a')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')).toBeUndefined() })

    // Now session-a picks up t1 (mid-turn, unsettled), while session-b stays completely idle.
    const t1 = m.accept('甲上的重启重排单')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')?.ticketId).toBe(t1) })
    // Add an undelivered note onto t0 while paused so t0 stays parked until restart launchLoop wakes parked work first.
    expect(m.h.saveSettings({ canvas: 'team', router: 'session-r', paused: true }, () => true)).toMatchObject({ ok: true })
    m.h.engine.note(t0, 'wake parked t0 on session-a first')
    await m.h.stop()

    const settingsPath = join(m.home, 'superagent', 'settings.json')
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
    settings.paused = false
    writeFileSync(settingsPath, JSON.stringify(settings))

    const h2 = m.startFresh()
    await vi.waitFor(() => {
      // session-a is busy running t0; session-b is idle; t1 MUST queue in member-busy on session-a, never jump to session-b.
      expect(h2.executor.bindingOf('session-a')?.ticketId).toBe(t0)
      expect(h2.executor.bindingOf('session-b')).toBeUndefined()
      expect(h2.executor.queued()).toEqual([expect.objectContaining({ ticketId: t1, reason: 'member-busy', member: 'session-a' })])
    })
    expect(h2.executor.loadOf('session-a').queued).toBe(1)

    // Once session-a finishes t0, t1 launches on session-a.
    expect(h2.report('session-a', { state: 'ready', summary: 't0 done' }, t0)).toMatchObject({ ok: true })
    await vi.waitFor(() => {
      expect(h2.executor.bindingOf('session-a')?.ticketId).toBe(t1)
    })
    expect(h2.executor.bindingOf('session-b')).toBeUndefined()
    await h2.stop()
  })

  it('follows move-seat replacement session after restart (both before restart and while queued after restart)', async () => {
    let pool = ['session-a', 'session-b', 'session-c']
    const m = await boot({ members: () => pool })
    m.h.pass()
    // Run t1 on session-b (un-designated) by occupying session-a first.
    const blocker = m.accept('占住甲')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')?.ticketId).toBe(blocker) })
    const t1 = m.accept('乙上的单子将换席位')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-b')?.ticketId).toBe(t1) })
    expect(m.h.report('session-a', { state: 'ready', summary: '释放甲' }, blocker)).toMatchObject({ ok: true })
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')).toBeUndefined() })

    // Subcase 1: move-seat happened BEFORE restart (and session-b left the pool across restart).
    const seatB = m.h.named.seatIdOf('session-b')!
    expect(seatB).toMatch(/^seat-/)
    expect(m.h.named.moveSeat(seatB, 'session-c')).toEqual({ ok: true, seatId: seatB })
    pool = ['session-a', 'session-c']

    // session-a is earlier and idle, yet t1 must follow the moved seat onto session-c!
    const h2 = await m.restart(m.h, { members: () => pool })
    await vi.waitFor(() => {
      expect(h2.executor.bindingFor('session-c', t1)).toBeDefined()
    })
    expect(h2.executor.bindingOf('session-a')).toBeUndefined()
    await h2.stop()

    // Subcase 2: move-seat happens AFTER restart while the restarted ticket is queued (member-busy) on session-b;
    // onSeatMoved -> remapMember immediately moves affinity to session-c and lets session-c report with the pre-restart run.
    let pool2 = ['session-a', 'session-b', 'session-c']
    const m2 = await boot({ members: () => pool2 })
    m2.h.pass()
    const holdA = m2.accept('占住甲2')
    await vi.waitFor(() => { expect(m2.h.executor.bindingOf('session-a')?.ticketId).toBe(holdA) })
    const tParked = m2.accept('乙上的停泊单')
    await vi.waitFor(() => { expect(m2.h.executor.bindingOf('session-b')?.ticketId).toBe(tParked) })
    m2.h.memberIdle('session-b')
    await vi.waitFor(() => { expect(m2.h.executor.bindingOf('session-b')).toBeUndefined() })
    const tQueued = m2.accept('重启后排队再换席位')
    await vi.waitFor(() => { expect(m2.h.executor.bindingOf('session-b')?.ticketId).toBe(tQueued) })
    const preRestartRun = m2.h.executor.bindingOf('session-b')!.run!
    expect(m2.h.report('session-a', { state: 'ready', summary: '释放甲2' }, holdA)).toMatchObject({ ok: true })
    expect(m2.h.saveSettings({ canvas: 'team', router: 'session-r', paused: true }, () => true)).toMatchObject({ ok: true })
    m2.h.engine.note(tParked, 'wake tParked on session-b first')
    await m2.h.stop()

    const sPath2 = join(m2.home, 'superagent', 'settings.json')
    const s2 = JSON.parse(readFileSync(sPath2, 'utf8')) as Record<string, unknown>
    s2.paused = false
    writeFileSync(sPath2, JSON.stringify(s2))

    const h3 = m2.startFresh({ members: () => pool2 })
    await vi.waitFor(() => {
      expect(h3.executor.bindingOf('session-b')?.ticketId).toBe(tParked)
      expect(h3.executor.queued()).toEqual([expect.objectContaining({ ticketId: tQueued, reason: 'member-busy', member: 'session-b' })])
    })
    const seatB2 = h3.named.seatIdOf('session-b')!
    expect(h3.named.moveSeat(seatB2, 'session-c')).toEqual({ ok: true, seatId: seatB2 })
    await vi.waitFor(() => {
      expect(h3.executor.bindingFor('session-c', tQueued)).toBeDefined()
    })
    expect(h3.executor.bindingOf('session-a')).toBeUndefined()
    // Replacement session-c can report using the pre-restart run; superseded session-b cannot.
    expect(h3.report('session-b', { state: 'ready', summary: 'old seat cannot report' }, tQueued, undefined, preRestartRun)).toMatchObject({ ok: true, stale: true, reconciled: true })
    expect(h3.store.tickets.get(tQueued)!.ended).toBeUndefined()
    const resC = h3.report('session-c', { state: 'ready', summary: 'replacement finished with old run' }, tQueued, undefined, preRestartRun)
    expect(resC).toMatchObject({ ok: true, ticketId: tQueued })
    expect((resC as { stale?: boolean }).stale).toBeUndefined()
    expect(h3.store.tickets.get(tQueued)!.ended?.outcome).toBe('completed')
    await h3.stop()
  })

  it('falls back to normal matching when original member left the team, is excluded, or is explicitly reassigned', async () => {
    // 1. Original member leaves team while host is stopped -> non-named restarted ticket must NOT stall in member-absent.
    let pool = ['session-a', 'session-b']
    const m1 = await boot({ members: () => pool })
    const tLeft = m1.accept('原成员离队')
    await vi.waitFor(() => { expect(m1.h.executor.bindingOf('session-a')?.ticketId).toBe(tLeft) })
    pool = ['session-b']
    const hLeft = await m1.restart(m1.h, { members: () => pool })
    await vi.waitFor(() => {
      expect(hLeft.executor.bindingFor('session-b', tLeft)).toBeDefined()
    })
    // Departed original member cannot report on session-b's ticket.
    expect(hLeft.report('session-a', { state: 'ready', summary: 'stale departed' }, tLeft)).toMatchObject({ ok: false, code: 'not-yours' })
    await hLeft.stop()

    // 2. Original member is excluded by credential-exclusion -> falls back to idle peer.
    const m2 = await boot({ members: () => ['session-a', 'session-b'] })
    const tExcl = m2.accept('原成员被排除')
    await vi.waitFor(() => { expect(m2.h.executor.bindingOf('session-a')?.ticketId).toBe(tExcl) })
    const originTriggerId = m2.h.store.tickets.get(tExcl)!.origin.triggerId
    await m2.h.stop()
    writeFileSync(join(m2.home, 'superagent', 'credential-exclusions.json'), JSON.stringify({ [originTriggerId]: 'session-a' }))
    const hExcl = m2.startFresh()
    await vi.waitFor(() => {
      expect(hExcl.executor.bindingFor('session-b', tExcl)).toBeDefined()
    })
    await hExcl.stop()

    // 3. Explicit reassignment while queued on busy original member -> moves to new member and blocks old member's report.
    const m3 = await boot({ members: () => ['session-a', 'session-b'] })
    const tBusy = m3.accept('占住甲的停泊单')
    await vi.waitFor(() => { expect(m3.h.executor.bindingOf('session-a')?.ticketId).toBe(tBusy) })
    m3.h.memberIdle('session-a')
    await vi.waitFor(() => { expect(m3.h.executor.bindingOf('session-a')).toBeUndefined() })
    const tReassign = m3.accept('重启后被显式改派')
    await vi.waitFor(() => { expect(m3.h.executor.bindingOf('session-a')?.ticketId).toBe(tReassign) })
    const oldRun = m3.h.executor.bindingOf('session-a')!.run!
    expect(m3.h.saveSettings({ canvas: 'team', router: 'session-r', paused: true }, () => true)).toMatchObject({ ok: true })
    m3.h.engine.note(tBusy, 'wake tBusy first')
    await m3.h.stop()

    const sPath = join(m3.home, 'superagent', 'settings.json')
    const s = JSON.parse(readFileSync(sPath, 'utf8')) as Record<string, unknown>
    s.paused = false
    writeFileSync(sPath, JSON.stringify(s))

    const h3 = m3.startFresh()
    await vi.waitFor(() => {
      expect(h3.executor.queued()).toEqual([expect.objectContaining({ ticketId: tReassign, reason: 'member-busy', member: 'session-a' })])
    })
    expect(h3.assignTicket(tReassign, 'session-b')).toMatchObject({ ok: true })
    await vi.waitFor(() => {
      expect(h3.executor.bindingFor('session-b', tReassign)).toBeDefined()
    })
    // Old member reporting without run or with pre-restart run cannot overwrite session-b's assignment.
    expect(h3.report('session-a', { state: 'ready', summary: 'old hijack no run' }, tReassign)).toMatchObject({ ok: false, code: 'not-yours' })
    expect(h3.report('session-a', { state: 'ready', summary: 'old hijack old run' }, tReassign, undefined, oldRun)).toMatchObject({ ok: true, stale: true, reconciled: true })
    expect(h3.store.tickets.get(tReassign)!.ended).toBeUndefined()
    await h3.stop()
  })

  it('lands pre-restart member report with old run on the newly running post-restart assignment', async () => {
    const m = await boot({ members: () => ['session-a', 'session-b'] })
    const t1 = m.accept('带旧 run 汇报')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')?.ticketId).toBe(t1) })
    const oldRun = m.h.executor.bindingOf('session-a')!.run!
    const h2 = await m.restart(m.h)
    await vi.waitFor(() => {
      expect(h2.store.tickets.get(t1)!.assignments.map(a => a.state)).toEqual(['ended', 'running'])
      expect(h2.executor.bindingFor('session-a', t1)).toBeDefined()
    })
    const newRun = h2.executor.bindingFor('session-a', t1)!.run!
    expect(newRun).not.toBe(oldRun)

    // Reporting with the pre-restart run MUST land on the current assignment, not be dropped as stale.
    const res = h2.report('session-a', { state: 'ready', summary: 'done using pre-restart run' }, t1, undefined, oldRun)
    expect(res).toMatchObject({ ok: true, ticketId: t1 })
    expect((res as { stale?: boolean }).stale).toBeUndefined()
    expect(h2.store.tickets.get(t1)!.ended?.outcome).toBe('completed')
    expect(h2.store.tickets.get(t1)!.assignments.at(-1)!.report?.summary).toBe('done using pre-restart run')
    expect(m.wrongIdRefusals(h2)).toBe(0)
    await h2.stop()
  })

  it('lands pre-restart member report while restarted assignment is still pending (no run and old run) without superagent-wrong-id', async () => {
    // Subcase A: member busy on t0 so restarted t1 is queued (pending) -> report with ticketId & NO run lands cleanly.
    const m = await boot({ members: () => ['session-a', 'session-b'] })
    const t0 = m.accept('甲的停泊单')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')?.ticketId).toBe(t0) })
    m.h.memberIdle('session-a')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')).toBeUndefined() })

    const t1 = m.accept('排队等原成员时无 run 汇报')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')?.ticketId).toBe(t1) })
    const oldRun1 = m.h.executor.bindingOf('session-a')!.run!
    expect(m.h.saveSettings({ canvas: 'team', router: 'session-r', paused: true }, () => true)).toMatchObject({ ok: true })
    m.h.engine.note(t0, 'wake t0 on session-a')
    await m.h.stop()

    const sPath = join(m.home, 'superagent', 'settings.json')
    const s = JSON.parse(readFileSync(sPath, 'utf8')) as Record<string, unknown>
    s.paused = false
    writeFileSync(sPath, JSON.stringify(s))

    const h2 = m.startFresh()
    await vi.waitFor(() => {
      expect(h2.executor.bindingOf('session-a')?.ticketId).toBe(t0)
      expect(h2.executor.queued()).toEqual([expect.objectContaining({ ticketId: t1, reason: 'member-busy', member: 'session-a' })])
    })

    // First verify malformed report rolls back cleanly without leaving a stray binding or starting the pending assignment.
    const bad = h2.report('session-a', { state: 'ready', summary: 'bad', question: 'cannot ask with ready' }, t1)
    expect(bad).toMatchObject({ ok: false, code: 'refused' })
    expect(h2.store.tickets.get(t1)!.assignments.at(-1)!.state).toBe('pending')
    expect(h2.executor.bindingFor('session-a', t1)).toBeUndefined()

    // Progress report without run lands on A2 (parked since session-a is busy on t0), preserving t0's active slot!
    const prog = h2.report('session-a', { state: 'progress', summary: 'still finishing from before restart' }, t1)
    expect(prog).toMatchObject({ ok: true, ticketId: t1 })
    expect(h2.store.tickets.get(t1)!.assignments.at(-1)!.state).toBe('running')
    expect(h2.store.tickets.get(t1)!.assignments.at(-1)!.report?.summary).toBe('still finishing from before restart')
    expect(h2.executor.bindingOf('session-a')?.ticketId).toBe(t0)
    expect(h2.executor.bindingFor('session-a', t1)).toBeDefined()

    // Follow-up ready report carrying old pre-restart run ALSO lands on A2!
    const done = h2.report('session-a', { state: 'ready', summary: 'finished with old run' }, t1, undefined, oldRun1)
    expect(done).toMatchObject({ ok: true, ticketId: t1 })
    expect((done as { stale?: boolean }).stale).toBeUndefined()
    expect(h2.store.tickets.get(t1)!.ended?.outcome).toBe('completed')
    expect(m.wrongIdRefusals(h2)).toBe(0)
    await h2.stop()

    // Subcase B: report with old pre-restart run directly while A2 is still pending (before launch microtask fires).
    const mB = await boot({ members: () => ['session-a', 'session-b'] })
    const tB = mB.accept('启动瞬间带旧 run 汇报')
    await vi.waitFor(() => { expect(mB.h.executor.bindingOf('session-a')?.ticketId).toBe(tB) })
    const oldRunB = mB.h.executor.bindingOf('session-a')!.run!
    await mB.h.stop()

    const hB = mB.startFresh()
    // Synchronously right after start(), A2 is still pending!
    expect(hB.store.tickets.get(tB)!.assignments.map(a => a.state)).toEqual(['ended', 'pending'])
    const resB = hB.report('session-a', { state: 'ready', summary: 'immediate old-run report' }, tB, undefined, oldRunB)
    expect(resB).toMatchObject({ ok: true, ticketId: tB })
    expect((resB as { stale?: boolean }).stale).toBeUndefined()
    expect(hB.store.tickets.get(tB)!.ended?.outcome).toBe('completed')
    expect(mB.wrongIdRefusals(hB)).toBe(0)
    await hB.stop()
  })

  it('returns clear restart-pending re-read prompt without superagent-wrong-id when restarted ticket is paused/held', async () => {
    const m = await boot({ members: () => ['session-a', 'session-b'] })
    const t1 = m.accept('暂停态重启单')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')?.ticketId).toBe(t1) })
    expect(m.h.saveSettings({ canvas: 'team', router: 'session-r', paused: true }, () => true)).toMatchObject({ ok: true })
    const h2 = await m.restart(m.h)
    expect(h2.store.tickets.get(t1)!.assignments.map(a => a.state)).toEqual(['ended', 'pending'])

    const res = h2.report('session-a', { state: 'progress', summary: 'reporting while paused' }, t1)
    expect(res).toMatchObject({ ok: false, code: 'restart-pending', ticketId: t1 })
    expect((res as { error: string }).error).toContain('a2a_ticket_read')
    expect(m.wrongIdRefusals(h2)).toBe(0)
    await h2.stop()
  })

  it('reconciles an orphaned mid-turn assignment onto its move-seat successor on restart and accepts successor reports', async () => {
    let pool = ['session-a', 'session-b', 'session-c']
    const m = await boot({ members: () => pool })
    m.h.pass()
    const blocker = m.accept('占住甲')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')?.ticketId).toBe(blocker) })
    const t1 = m.accept('孤儿单随席位迁移')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-b')?.ticketId).toBe(t1) })
    expect(m.h.report('session-a', { state: 'ready', summary: '释放甲' }, blocker)).toMatchObject({ ok: true })
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')).toBeUndefined() })

    const seatB = m.h.named.seatIdOf('session-b')!
    expect(m.h.named.moveSeat(seatB, 'session-c')).toEqual({ ok: true, seatId: seatB })
    await m.h.stop()

    // Simulate executor.json losing bindings/parked while session-b left and seats.json knows seatB -> session-c.
    const execPath = join(m.home, 'superagent', 'executor.json')
    const raw = JSON.parse(readFileSync(execPath, 'utf8')) as Record<string, unknown>
    raw.bindings = []
    raw.parked = []
    writeFileSync(execPath, JSON.stringify(raw))

    pool = ['session-a', 'session-c']
    const h2 = m.startFresh({ members: () => pool })
    await vi.waitFor(() => {
      expect(h2.store.tickets.get(t1)!.assignments.map(a => a.state)).toEqual(['ended', 'running'])
      expect(h2.executor.bindingFor('session-c', t1)).toBeDefined()
    })
    // Superseded session-b cannot hijack session-c's ticket; replacement session-c succeeds.
    expect(h2.report('session-b', { state: 'ready', summary: 'old seat hijack' }, t1)).toMatchObject({ ok: false, code: 'not-yours' })
    expect(h2.report('session-c', { state: 'ready', summary: 'successor finished' }, t1)).toMatchObject({ ok: true, ticketId: t1 })
    await h2.stop()
  })

  it('keeps new dispatches naming the prior member on that member when it stays in the team after move-seat', async () => {
    const m = await boot({ members: () => ['session-a', 'session-b', 'session-c'] })
    m.h.pass()
    const seatB = m.h.named.seatIdOf('session-b')!
    expect(seatB).toMatch(/^seat-/)
    expect(m.h.named.moveSeat(seatB, 'session-c')).toEqual({ ok: true, seatId: seatB })

    // Immediately after move-seat (before syncSeats runs on pass()), setMember directly for session-b must still go to session-b.
    const tImmediate = m.accept('换席后立刻指名旧成员', 'session-a')
    await vi.waitFor(() => { expect(m.h.executor.bindingFor('session-a', tImmediate)).toBeDefined() })
    expect(m.h.report('session-a', { state: 'ready', summary: 'done' }, tImmediate)).toMatchObject({ ok: true })
    // Create a pending ticket via engine without running pass() after moveSeat:
    const rawAsked = m.h.request('未 syncSeats 直接指名旧成员') as { triggerId: string }
    m.h.pass()
    const seatBNow = m.h.named.seatIdOf('session-b')!
    expect(m.h.named.moveSeat(seatBNow, 'session-c')).toEqual({ ok: true, seatId: seatBNow })
    // Directly accept for session-b WITHOUT calling pass() first (session-b has no seat yet, only pool membership!).
    const { routeItem } = await import('../../src/superagent/host/tools.ts')
    const outDirect = routeItem(m.h, { trigger_id: rawAsked.triggerId, kind: 'accept', title: '未 syncSeats 直接指名旧成员', scope: 's', reason: 'r', member: 'session-b' } as never) as { ok: true; ticket_id: string }
    expect(outDirect.ok).toBe(true)
    await vi.waitFor(() => {
      expect(m.h.executor.bindingFor('session-b', outDirect.ticket_id)).toBeDefined()
    })
    expect(m.h.executor.bindingFor('session-c', outDirect.ticket_id)).toBeUndefined()
    expect(m.h.report('session-b', { state: 'ready', summary: 'done on b' }, outDirect.ticket_id)).toMatchObject({ ok: true })

    // After syncSeats mints a new seat for session-b, successorOf stops forwarding and naming session-b stays on session-b.
    m.h.pass()
    const newSeatB = m.h.named.seatIdOf('session-b')
    expect(newSeatB).toMatch(/^seat-/)
    expect(newSeatB).not.toBe(seatBNow)
    expect(m.h.named.successorOf('session-b')).toBeUndefined()
    const tAfterSync = m.accept('换席并 syncSeats 后指名旧成员', 'session-b')
    await vi.waitFor(() => {
      expect(m.h.executor.bindingFor('session-b', tAfterSync)).toBeDefined()
    })
    expect(m.h.executor.bindingFor('session-c', tAfterSync)).toBeUndefined()
    await m.h.stop()
  })

  it('rejects pre-restart run and pending claim after a non-restart retry breaks the hostRestarted chain, while preserving double-restart chains', async () => {
    // Subcase 1: a runs A1 (R1) -> restart -> A2 on a -> a fails -> retryTicket creates A3 -> R1 must be stale and must NOT complete A3.
    const m = await boot({ members: () => ['session-a', 'session-b'] })
    const t1 = m.accept('重启后再失败重试')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')?.ticketId).toBe(t1) })
    const r1 = m.h.executor.bindingOf('session-a')!.run!

    const h2 = await m.restart(m.h)
    await vi.waitFor(() => {
      expect(h2.store.tickets.get(t1)!.assignments.map(a => a.state)).toEqual(['ended', 'running'])
      expect(h2.executor.bindingFor('session-a', t1)).toBeDefined()
    })
    expect(h2.report('session-a', { state: 'failed', summary: 'failed after restart' }, t1)).toMatchObject({ ok: true })
    h2.memberIdle('session-a')
    await vi.waitFor(() => { expect(h2.executor.bindingOf('session-a')).toBeUndefined() })

    // Create A3 via retryTicket while paused first to verify A3 pending cannot be claimed by unattributed report either.
    expect(h2.saveSettings({ canvas: 'team', router: 'session-r', paused: true }, () => true)).toMatchObject({ ok: true })
    h2.retryTicket(t1)
    expect(h2.store.tickets.get(t1)!.assignments.map(a => a.state)).toEqual(['ended', 'ended', 'pending'])
    expect(h2.report('session-a', { state: 'ready', summary: 'pre-restart unattributed on A3 pending' }, t1)).toMatchObject({ ok: false, code: 'not-yours' })
    expect(h2.report('session-a', { state: 'ready', summary: 'pre-restart old run on A3 pending' }, t1, undefined, r1)).toMatchObject({ ok: true, stale: true, reconciled: true })
    expect(h2.store.tickets.get(t1)!.ended).toBeUndefined()

    // Unpause so A3 launches on session-a; old R1 must STILL be stale and leave A3 open!
    expect(h2.saveSettings({ canvas: 'team', router: 'session-r', paused: false }, () => true)).toMatchObject({ ok: true })
    h2.executor.launch()
    await vi.waitFor(() => {
      expect(h2.store.tickets.get(t1)!.assignments.map(a => a.state)).toEqual(['ended', 'ended', 'running'])
      expect(h2.executor.bindingFor('session-a', t1)).toBeDefined()
    })
    const staleRes = h2.report('session-a', { state: 'ready', summary: 'stale r1 on A3' }, t1, undefined, r1)
    expect(staleRes).toMatchObject({ ok: true, stale: true, reconciled: true })
    expect(h2.store.tickets.get(t1)!.ended).toBeUndefined()
    await h2.stop()

    // Subcase 2: consecutive double restart (A1 hostRestarted -> A2 hostRestarted -> A3) keeps R1 persisted and valid on A3.
    const m2 = await boot({ members: () => ['session-a', 'session-b'] })
    const t2 = m2.accept('连续两次重启保持旧 run')
    await vi.waitFor(() => { expect(m2.h.executor.bindingOf('session-a')?.ticketId).toBe(t2) })
    const firstRun = m2.h.executor.bindingOf('session-a')!.run!

    const hMid = await m2.restart(m2.h)
    await vi.waitFor(() => {
      expect(hMid.store.tickets.get(t2)!.assignments.map(a => a.state)).toEqual(['ended', 'running'])
    })
    const hFinal = await m2.restart(hMid)
    await vi.waitFor(() => {
      expect(hFinal.store.tickets.get(t2)!.assignments.map(a => a.state)).toEqual(['ended', 'ended', 'running'])
      expect(hFinal.executor.bindingFor('session-a', t2)).toBeDefined()
    })
    const okRes = hFinal.report('session-a', { state: 'ready', summary: 'finished with firstRun after double restart' }, t2, undefined, firstRun)
    expect(okRes).toMatchObject({ ok: true, ticketId: t2 })
    expect((okRes as { stale?: boolean }).stale).toBeUndefined()
    expect(hFinal.store.tickets.get(t2)!.ended?.outcome).toBe('completed')
    await hFinal.stop()
  })

  it('enforces concurrency, reconcile-blocked, run-attribution, consumed-run, and clearMember guards on restart claims', async () => {
    // 1. Busy member claiming pending restart binds as parked (never consumes a second active execution slot).
    const m = await boot({ members: () => ['session-a', 'session-b'] })
    const t0 = m.accept('占槽停泊单')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')?.ticketId).toBe(t0) })
    m.h.memberIdle('session-a')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')).toBeUndefined() })
    const t1 = m.accept('重启待认领单')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')?.ticketId).toBe(t1) })
    const oldRun = m.h.executor.bindingOf('session-a')!.run!
    expect(m.h.saveSettings({ canvas: 'team', router: 'session-r', paused: true }, () => true)).toMatchObject({ ok: true })
    m.h.engine.note(t0, 'wake t0')
    await m.h.stop()

    const sPath = join(m.home, 'superagent', 'settings.json')
    const s = JSON.parse(readFileSync(sPath, 'utf8')) as Record<string, unknown>
    s.paused = false
    writeFileSync(sPath, JSON.stringify(s))

    const h2 = m.startFresh()
    await vi.waitFor(() => {
      expect(h2.executor.bindingOf('session-a')?.ticketId).toBe(t0)
      expect(h2.executor.queued()).toEqual([expect.objectContaining({ ticketId: t1, reason: 'member-busy', member: 'session-a' })])
    })
    expect(h2.report('session-a', { state: 'progress', summary: 'working while parked' }, t1)).toMatchObject({ ok: true, ticketId: t1 })
    const slot = h2.executor.slotStateOf('session-a')
    expect(slot.executionSlotsUsed).toBe(1)
    expect(slot.activeBindings.map(b => b.ticketId)).toEqual([t0])
    expect(slot.parkedTickets.map(b => b.ticketId)).toContain(t1)

    // 2. clearMember clears restartOrigin so subsequent oldRun cannot map onto the ticket once cleared (on a separate pending ticket).
    h2.executor.clearMember(t1)
    expect(h2.report('session-a', { state: 'ready', summary: 'old run after clearMember' }, t1, undefined, oldRun)).toMatchObject({ ok: true, stale: true, reconciled: true })
    expect(h2.store.tickets.get(t1)!.ended).toBeUndefined()
    await h2.stop()

    // 3. T08 consumed current run blocks pre-restart old run, and requiresRunAttribution blocks unattributed pending claim.
    const m3 = await boot({ members: () => ['session-a', 'session-b'] })
    const t3 = m3.accept('T08 已消费新 run 隔离')
    await vi.waitFor(() => { expect(m3.h.executor.bindingOf('session-a')?.ticketId).toBe(t3) })
    const rOld = m3.h.executor.bindingOf('session-a')!.run!
    const h3 = await m3.restart(m3.h)
    await vi.waitFor(() => {
      expect(h3.executor.bindingFor('session-a', t3)).toBeDefined()
    })
    const liveBinding = h3.executor.bindingFor('session-a', t3)!
    await vi.waitFor(() => { expect(h3.store.tickets.get(t3)!.undelivered).toHaveLength(0) })
    h3.executor.memberRead('session-a', liveBinding.run)
    const rel = h3.executor.releaseDeliveredSlot({
      operationId: 'op-t3-rel',
      ticketId: t3,
      assignmentId: liveBinding.assignmentId,
      run: liveBinding.run!,
      reason: 'formal delivery',
      actor: 'owner',
      at: new Date().toISOString(),
      evidence: {
        pr: 'https://github.com/owner/repo/pull/1',
        head: '1234567890abcdef',
        base: 'next/0.8',
        tree: 'fedcba0987654321',
        verdict: 'PASS',
        cleanup: true,
      },
    })
    expect(rel.ok).toBe(true)
    // Old pre-restart run must be rejected as stale once the current run was consumed!
    expect(h3.report('session-a', { state: 'ready', summary: 'late old run after release' }, t3, undefined, rOld)).toMatchObject({ ok: true, stale: true, reconciled: true })
    expect(h3.store.tickets.get(t3)!.ended).toBeUndefined()

    // While requiresRunAttribution(session-a) is true, an unattributed report on a genuinely unbound pending restart ticket reconciles as stale instead of claiming.
    const t4 = m3.accept('无 run 归属守卫', 'session-a', h3)
    await vi.waitFor(() => { expect(h3.executor.bindingOf('session-a')?.ticketId).toBe(t4) })
    expect(h3.saveSettings({ canvas: 'team', router: 'session-r', paused: true }, () => true)).toMatchObject({ ok: true })
    await h3.stop()
    const h4 = m3.startFresh()
    expect(h4.store.tickets.get(t4)!.assignments.map(a => a.state)).toEqual(['ended', 'pending'])
    expect(h4.executor.bindingFor('session-a', t4)).toBeUndefined()
    expect(h4.report('session-a', { state: 'ready', summary: 'unattributed when attribution required' }, t4)).toMatchObject({ ok: true, stale: true, reconciled: true })
    expect(h4.store.tickets.get(t4)!.ended).toBeUndefined()
    await h4.stop()

    // 4. Reconcile-blocked (`hasPendingReconcile()`) returns `restart-pending` without starting the pending assignment or recording wrong-id.
    const m4 = await boot({ members: () => ['session-a', 'session-b'] })
    const t5 = m4.accept('对账挂起态不认领')
    await vi.waitFor(() => { expect(m4.h.executor.bindingOf('session-a')?.ticketId).toBe(t5) })
    expect(m4.h.saveSettings({ canvas: 'team', router: 'session-r', paused: true }, () => true)).toMatchObject({ ok: true })
    await m4.h.stop()
    const h5 = m4.startFresh()
    expect(h5.store.tickets.get(t5)!.assignments.map(a => a.state)).toEqual(['ended', 'pending'])
    expect(h5.executor.bindingFor('session-a', t5)).toBeUndefined()
    // Unpause while reconcile-blocked: only hasPendingReconcile() holds the pending restart assignment.
    vi.spyOn(h5.executor, 'hasPendingReconcile').mockReturnValue(true)
    expect(h5.saveSettings({ canvas: 'team', router: 'session-r', paused: false }, () => true)).toMatchObject({ ok: true })
    const heldRes = h5.report('session-a', { state: 'progress', summary: 'during supersede reconcile' }, t5)
    expect(heldRes).toMatchObject({ ok: false, code: 'restart-pending', ticketId: t5 })
    expect(h5.store.tickets.get(t5)!.assignments.at(-1)!.state).toBe('pending')
    expect(m4.wrongIdRefusals(h5)).toBe(0)
    await h5.stop()
  })

  it('drops the restart affinity when a blocked ticket is unbound, so the old seat and its pre-restart run cannot take it back (#1265)', async () => {
    const { runOf } = await import('../../src/superagent/host/executor.ts')
    const m = await boot({ members: () => ['session-a', 'session-b'] })
    const t1 = m.accept('重启后阻塞再摘绑定')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-a')?.ticketId).toBe(t1) })
    const r1 = m.h.executor.bindingOf('session-a')!.run!
    const h2 = await m.restart(m.h)
    await vi.waitFor(() => { expect(h2.executor.bindingFor('session-a', t1)?.card).toBeUndefined(); expect(h2.executor.bindingFor('session-a', t1)).toBeDefined() })
    expect(h2.report('session-a', { state: 'blocked', summary: 'waiting for a person' }, t1, undefined, runOf(h2.executor.bindingFor('session-a', t1)!))).toMatchObject({ ok: true })
    const affinity = (): { origin: unknown; runs: unknown[] } => {
      const raw = JSON.parse(readFileSync(join(m.home, 'superagent', 'executor.json'), 'utf8')) as { restartOrigin?: Record<string, unknown>; restartedRuns?: Record<string, { ticketId: string }> }
      return { origin: raw.restartOrigin?.[t1], runs: Object.values(raw.restartedRuns ?? {}).filter(row => row.ticketId === t1) }
    }
    expect(affinity().origin).toBeDefined()
    expect(affinity().runs).toHaveLength(1)

    // An unbind that cannot be saved changes nothing, the affinity included.
    const inner = h2.executor as unknown as { save(): void }
    const save = vi.spyOn(inner, 'save').mockImplementation(() => { throw new Error('disk full') })
    expect(h2.unbindBlocked({ ticketId: t1, reason: 'free the seat', actor: 'browser-owner' })).toMatchObject({ ok: false, code: 'storage-error' })
    save.mockRestore()
    inner.save()
    expect(affinity().origin).toBeDefined()
    expect(affinity().runs).toHaveLength(1)

    expect(h2.unbindBlocked({ ticketId: t1, reason: 'free the seat', actor: 'browser-owner' })).toMatchObject({ ok: true, unbound: true })
    expect(affinity()).toEqual({ origin: undefined, runs: [] })
    const stays = (host: typeof h2): void => {
      expect(host.report('session-a', { state: 'ready', summary: 'pre-restart run' }, t1, undefined, r1)).toMatchObject({ ok: true, stale: true })
      expect(host.report('session-a', { state: 'ready', summary: 'no run' }, t1)).not.toMatchObject({ ok: true, stage: { stage: 'person', action: 'review' } })
      expect(host.store.tickets.get(t1)!.ended).toBeUndefined()
      expect(host.executor.list().filter(b => b.ticketId === t1)).toEqual([])
    }
    stays(h2)

    const h3 = await m.restart(h2)
    stays(h3)
    // The old seat is busy with other work, so the answered ticket goes to the seat that is free.
    const other = m.accept('占住甲', 'session-a', h3)
    await vi.waitFor(() => { expect(h3.executor.bindingOf('session-a')?.ticketId).toBe(other) })
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(h3.answer(t1, 'here is what was missing')).toMatchObject({ ok: true })
    await vi.waitFor(() => { expect(h3.executor.bindingFor('session-b', t1)).toBeDefined() })
    expect(h3.report('session-a', { state: 'ready', summary: 'pre-restart run after the answer' }, t1, undefined, r1)).toMatchObject({ ok: true, stale: true })
    expect(h3.store.tickets.get(t1)!.ended).toBeUndefined()
    await h3.stop()
  })
})
