// @vitest-environment node
/**
 * #1051: after a host restart a member that was idle between turns still holds its running assignment (parked), and its
 * acknowledgement of the ticket's own trigger must find that ticket, not "no ticket is assigned" and not another ticket.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

async function boot(options: { members?: () => string[] } = {}) {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  const home = mkdtempSync(join(tmpdir(), 'sa-rebind-'))
  const sent: Array<[string, string]> = []
  const deps = {
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', ...(options.members?.() ?? ['session-m'])], remote: [] } : undefined,
    home,
    logger: { info: () => {}, warn: () => {} },
    deliverToSession: (id: string, text: string) => { sent.push([id, text]); return true },
    interval: () => () => {},
    memberTurn: () => ({ quiet: true, text: '' }),
    sessionName: (id: string) => id,
  }
  const h = new SuperagentHost(deps as never)
  expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true)).toMatchObject({ ok: true })
  h.start()
  const accept = async (text: string): Promise<{ ticket: string; trigger: string }> => {
    const before = sent.filter(([id, t]) => id === 'session-m' && t.startsWith('[superagent assignment]')).length
    const asked = h.request(text) as { triggerId: string }
    h.pass()
    const ticket = (routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title: text, scope: 's', reason: 'r' } as never) as { ticket_id: string }).ticket_id
    await vi.waitFor(() => { expect(sent.filter(([id, t]) => id === 'session-m' && t.startsWith('[superagent assignment]')).length).toBe(before + 1) })
    return { ticket, trigger: asked.triggerId }
  }
  const idle = async (host: typeof h) => { host.memberIdle('session-m'); await vi.waitFor(() => { expect(host.executor.bindingOf('session-m')).toBeUndefined() }) }
  const startFresh = () => { const next = new SuperagentHost(deps as never); next.start(); return next }
  const restart = async (host: typeof h) => { await host.stop(); return startFresh() }
  return { h, home, sent, accept, idle, startFresh, restart }
}

describe('#1051 a member that was idle between turns, before and after a host restart', () => {
  it('still reports on its running assignment by ticket id', async () => {
    const m = await boot()
    const { ticket } = await m.accept('做一件事')
    await m.idle(m.h)
    const h2 = await m.restart(m.h)
    const a = h2.store.tickets.get(ticket)!.assignments.at(-1)!
    expect(a.state).toBe('running')
    expect(h2.executor.list().map(b => b.ticketId)).toEqual([ticket])
    expect(h2.report('session-m', { state: 'progress', summary: 'still on it' }, ticket)).toMatchObject({ ok: true, ticketId: ticket })
    await h2.stop()
  })

  it('acknowledges the ticket\'s own trigger, on that ticket (parked, then after a restart)', async () => {
    const m = await boot()
    const { ticket, trigger } = await m.accept('做一件事')
    await m.idle(m.h)
    expect(m.h.takeUp('session-m', 'ack', trigger, 'taking it')).toMatchObject({ ok: true, ticketId: ticket, trigger_id: trigger })
    const h2 = await m.restart(m.h)
    expect(h2.takeUp('session-m', 'ack', trigger, 'taking it again')).toMatchObject({ ok: true, ticketId: ticket, trigger_id: trigger })
    await h2.stop()
  })

  it('acknowledges a parked ticket\'s trigger on that ticket, not on the ticket the member holds now', async () => {
    const m = await boot()
    const first = await m.accept('第一件事')
    await m.idle(m.h)
    const second = await m.accept('第二件事')
    expect(m.h.executor.bindingOf('session-m')?.ticketId).toBe(second.ticket)
    expect(m.h.takeUp('session-m', 'ack', first.trigger, 'the first one')).toMatchObject({ ok: true, ticketId: first.ticket })
    expect(m.h.takeUp('session-m', 'ack', second.trigger, 'the second one')).toMatchObject({ ok: true, ticketId: second.ticket })
    const h2 = await m.restart(m.h)
    expect(h2.takeUp('session-m', 'ack', first.trigger, 'again')).toMatchObject({ ok: true, ticketId: first.ticket })
    await h2.stop()
  })

  it('a trigger that belongs to none of the member\'s tickets is still refused', async () => {
    const m = await boot()
    await m.accept('做一件事')
    await m.idle(m.h)
    expect(m.h.takeUp('session-m', 'ack', 'not-a-trigger-of-this-team', 'x')).toMatchObject({ ok: false, code: 'not-assigned' })
    await m.h.stop()
  })

  it('reports without ticket_id when holding a sole parked running assignment after restart, and refuses when ambiguous', async () => {
    const m = await boot()
    const first = await m.accept('唯一停泊单')
    await m.idle(m.h)
    const h2 = await m.restart(m.h)
    // Sole parked running assignment: omitting ticket_id resolves that unique parked ticket instead of returning not-assigned.
    expect(h2.report('session-m', { state: 'progress', summary: 'continuing without ticket id' })).toMatchObject({ ok: true, ticketId: first.ticket })
    // Healthy bound running assignment still refuses retry (notRetryable).
    expect(() => h2.retryTicket(first.ticket)).toThrow(/notRetryable|Only an open ticket can be retried/)
    await h2.stop()

    // When the member holds two parked tickets, omitting ticket_id must stay refused so reports never land on the wrong ticket.
    const m2 = await boot()
    const a = await m2.accept('停泊甲')
    await m2.idle(m2.h)
    const b = await m2.accept('停泊乙')
    await m2.idle(m2.h)
    const h3 = await m2.restart(m2.h)
    expect(h3.report('session-m', { state: 'progress', summary: 'ambiguous' })).toMatchObject({ ok: false, code: 'not-assigned' })
    expect(h3.report('session-m', { state: 'progress', summary: 'explicit a' }, a.ticket)).toMatchObject({ ok: true, ticketId: a.ticket })
    expect(h3.report('session-m', { state: 'progress', summary: 'explicit b' }, b.ticket)).toMatchObject({ ok: true, ticketId: b.ticket })
    await h3.stop()
  })

  it('rebinds an orphaned idle running assignment to its known eligible member on restart so report and ack succeed', async () => {
    const m = await boot()
    const { ticket, trigger } = await m.accept('丢失 parked 绑定')
    await m.idle(m.h)
    await m.h.stop()

    // Simulate restart where executor.json lost the parked entry while ticketMembers/lastMembers still remember session-m.
    const execPath = join(m.home, 'superagent', 'executor.json')
    const raw = JSON.parse(readFileSync(execPath, 'utf8')) as Record<string, unknown>
    raw.bindings = []
    raw.parked = []
    writeFileSync(execPath, JSON.stringify(raw))

    const h2 = await m.restart(m.h)
    expect(h2.store.tickets.get(ticket)!.assignments.at(-1)!.state).toBe('running')
    expect(h2.executor.bindingFor('session-m', ticket)).toBeDefined()
    expect(h2.report('session-m', { state: 'progress', summary: 'rebound report accepted' }, ticket)).toMatchObject({ ok: true, ticketId: ticket })
    expect(h2.takeUp('session-m', 'ack', trigger, 'rebound ack accepted')).toMatchObject({ ok: true, ticketId: ticket, trigger_id: trigger })
    await h2.stop()
  })

  it('rebinds and restarts an orphaned mid-turn running assignment on its known eligible member after restart', async () => {
    const m = await boot()
    const { ticket } = await m.accept('回合中途丢失绑定')
    const oldAssignmentId = m.h.store.tickets.get(ticket)!.assignments[0]!.id
    await m.h.stop()

    // Simulate crash mid-turn (no idleAt yet) with bindings lost from executor.json but lastMembers intact.
    const execPath = join(m.home, 'superagent', 'executor.json')
    const raw = JSON.parse(readFileSync(execPath, 'utf8')) as Record<string, unknown>
    raw.bindings = []
    raw.parked = []
    writeFileSync(execPath, JSON.stringify(raw))

    const beforeAssigns = m.sent.filter(([id, text]) => id === 'session-m' && text.startsWith('[superagent assignment]')).length
    // Start synchronously (before launch microtask runs) so we also verify dropBinding immediately persisted the removal.
    const h2 = m.startFresh()
    const persistedAfterStart = JSON.parse(readFileSync(execPath, 'utf8')) as {
      bindings?: Array<{ assignmentId?: string }>
      parked?: Array<{ assignmentId?: string }>
    }
    expect([...(persistedAfterStart.bindings ?? []), ...(persistedAfterStart.parked ?? [])].map(b => b.assignmentId)).not.toContain(oldAssignmentId)

    await vi.waitFor(() => {
      expect(m.sent.filter(([id, text]) => id === 'session-m' && text.startsWith('[superagent assignment]')).length).toBeGreaterThan(beforeAssigns)
      expect(h2.store.tickets.get(ticket)!.assignments.map(a => a.state)).toEqual(['ended', 'running'])
    })
    const recovered = h2.store.tickets.get(ticket)!
    expect(recovered.assignments).toHaveLength(2)
    expect(recovered.assignments[0]!.state).toBe('ended')
    expect(recovered.assignments[1]!.state).toBe('running')
    expect(h2.report('session-m', { state: 'ready', summary: 'finished after restart recovery' }, ticket)).toMatchObject({ ok: true, ticketId: ticket })
    await h2.stop()
  })

  it('matches upstream interrupted() when a host note was delivered after idle and binding was lost before restart', async () => {
    // Compare two identical persisted states after idle + post-idle host note delivery:
    // (1) control keeps executor bindings and runs upstream executor.recover() -> interrupted()
    // (2) orphaned drops bindings/parked from executor.json and runs reconcileOrphanedRunningAssignments()
    const setupAfterIdleDelivery = async () => {
      const m = await boot()
      const { ticket } = await m.accept('停泊后追加宿主备注')
      await m.idle(m.h)
      await new Promise(resolve => setTimeout(resolve, 15))
      const beforeNotes = m.sent.filter(([id, text]) => id === 'session-m' && text.includes('post-idle host follow-up')).length
      m.h.engine.note(ticket, 'post-idle host follow-up')
      await vi.waitFor(() => {
        expect(m.sent.filter(([id, text]) => id === 'session-m' && text.includes('post-idle host follow-up')).length).toBe(beforeNotes + 1)
        const a = m.h.store.tickets.get(ticket)!.assignments.at(-1)!
        expect(a.deliveredAt).toBeDefined()
        expect(a.report).toBeDefined()
        expect(a.deliveredAt! >= a.report!.at).toBe(true)
      })
      const pre = m.h.store.tickets.get(ticket)!.assignments.at(-1)!
      expect(pre.idleAt).toBeDefined()
      expect(pre.report?.state).toBe('waiting')
      expect(pre.deliveredAt! >= pre.report!.at).toBe(true)
      await m.h.stop()
      return { m, ticket, oldAssignmentId: pre.id }
    }

    // Control path: bindings preserved -> upstream recover() calls interrupted() -> ends old assignment and restarts.
    const control = await setupAfterIdleDelivery()
    const hControl = control.m.startFresh()
    expect(hControl.store.tickets.get(control.ticket)!.assignments.map(a => a.state)).toEqual(['ended', 'pending'])
    await vi.waitFor(() => {
      expect(hControl.store.tickets.get(control.ticket)!.assignments.map(a => a.state)).toEqual(['ended', 'running'])
    })

    // Orphaned path: bindings/parked lost -> must match control (end old assignment + restart, never mis-park).
    const orphan = await setupAfterIdleDelivery()
    const execPath = join(orphan.m.home, 'superagent', 'executor.json')
    const raw = JSON.parse(readFileSync(execPath, 'utf8')) as Record<string, unknown>
    raw.bindings = []
    raw.parked = []
    writeFileSync(execPath, JSON.stringify(raw))

    const hOrphan = orphan.m.startFresh()
    expect(hOrphan.store.tickets.get(orphan.ticket)!.assignments.map(a => a.state)).toEqual(['ended', 'pending'])
    // Verify dropBinding immediately persisted removal of the ended assignment before launch microtask runs.
    const persisted = JSON.parse(readFileSync(execPath, 'utf8')) as {
      bindings?: Array<{ assignmentId?: string }>
      parked?: Array<{ assignmentId?: string }>
    }
    expect([...(persisted.bindings ?? []), ...(persisted.parked ?? [])].map(b => b.assignmentId)).not.toContain(orphan.oldAssignmentId)

    await vi.waitFor(() => {
      expect(hOrphan.store.tickets.get(orphan.ticket)!.assignments.map(a => a.state)).toEqual(['ended', 'running'])
    })
    expect(hOrphan.report('session-m', { state: 'ready', summary: 'recovered after post-idle delivery' }, orphan.ticket)).toMatchObject({ ok: true, ticketId: orphan.ticket })

    await hControl.stop()
    await hOrphan.stop()
  })

  it('restarts (does not park) an orphaned assignment that recorded idleAt without a settled report', async () => {
    const m = await boot()
    const { ticket } = await m.accept('仅记录 idleAt 无终结报告')
    const running = m.h.store.tickets.get(ticket)!.assignments[0]!
    // Simulate a non-quiet turn end (e.g. background shell job still running): idleAt set, no settled report.
    m.h.engine.turnEnded(ticket, running.id)
    await m.h.stop()

    const execPath = join(m.home, 'superagent', 'executor.json')
    const raw = JSON.parse(readFileSync(execPath, 'utf8')) as Record<string, unknown>
    raw.bindings = []
    raw.parked = []
    writeFileSync(execPath, JSON.stringify(raw))

    const h2 = m.startFresh()
    expect(h2.store.tickets.get(ticket)!.assignments.map(a => a.state)).toEqual(['ended', 'pending'])
    await vi.waitFor(() => {
      expect(h2.store.tickets.get(ticket)!.assignments.map(a => a.state)).toEqual(['ended', 'running'])
    })
    await h2.stop()
  })

  it('marks an orphaned running assignment with unknown holder retryable on restart (with host note) so retry succeeds', async () => {
    const m = await boot()
    const { ticket } = await m.accept('executor 文件丢失')
    await m.idle(m.h)
    await m.h.stop()

    // Wipe executor.json completely so the host cannot know which seat held the running assignment.
    rmSync(join(m.home, 'superagent', 'executor.json'), { force: true })

    const h2 = await m.restart(m.h)
    const afterRestart = h2.store.tickets.get(ticket)!
    expect(afterRestart.assignments.at(-1)!.state).toBe('running')
    expect(afterRestart.delivery?.error).toContain('without an executor binding')
    const hostNotes = afterRestart.inputs.filter(i => i.kind === 'note' && i.text.includes('without an executor binding'))
    expect(hostNotes).toHaveLength(1)

    // Repeated restart before retry is idempotent (no duplicate host note).
    const h3 = await m.restart(h2)
    expect(h3.store.tickets.get(ticket)!.inputs.filter(i => i.kind === 'note' && i.text.includes('without an executor binding'))).toHaveLength(1)

    // Seat without binding is still refused, while retry immediately accepts and dispatches a fresh assignment.
    expect(h3.report('session-m', { state: 'progress', summary: 'unowned' }, ticket)).toMatchObject({ ok: false, code: 'not-yours' })
    const beforeAssigns = m.sent.filter(([id, text]) => id === 'session-m' && text.startsWith('[superagent assignment]')).length
    const retried = h3.retryTicket(ticket)
    expect(retried.assignments).toHaveLength(2)
    expect(retried.assignments[0]!.state).toBe('ended')
    await vi.waitFor(() => {
      expect(m.sent.filter(([id, text]) => id === 'session-m' && text.startsWith('[superagent assignment]')).length).toBeGreaterThan(beforeAssigns)
    })
    expect(h3.report('session-m', { state: 'ready', summary: 'completed after retry' }, ticket)).toMatchObject({ ok: true, ticketId: ticket })
    await h3.stop()
  })

  it('allows retryTicket on a runtime-unbound running assignment while keeping bound running assignments non-retryable', async () => {
    let pool = ['session-m', 'session-n']
    const m = await boot({ members: () => pool })
    const { ticket } = await m.accept('离队成员遗留 running')
    await m.idle(m.h)
    await m.h.stop()

    // Prior holder session-m left the team pool and executor.json lost its binding.
    pool = ['session-n']
    const execPath = join(m.home, 'superagent', 'executor.json')
    const raw = JSON.parse(readFileSync(execPath, 'utf8')) as Record<string, unknown>
    raw.bindings = []
    raw.parked = []
    writeFileSync(execPath, JSON.stringify(raw))

    const h2 = await m.restart(m.h)
    expect(h2.store.tickets.get(ticket)!.delivery?.error).toContain('without an executor binding')
    // Clear delivery to verify runtime retryTicket itself also handles an unbound running assignment without deadlocking.
    const t = h2.store.tickets.get(ticket)!
    delete t.delivery
    h2.store.tickets.save(t)
    const retried = h2.retryTicket(ticket)
    expect(retried.assignments).toHaveLength(2)
    expect(retried.assignments[0]!.state).toBe('ended')
    await vi.waitFor(() => {
      expect(h2.executor.bindingFor('session-n', ticket)).toBeDefined()
    })
    // Once session-n holds the new running assignment, retryTicket refuses again (healthy running ticket).
    expect(() => h2.retryTicket(ticket)).toThrow(/notRetryable|Only an open ticket can be retried/)
    await h2.stop()
  })

  it('persists executor.json immediately when dropBinding removes an active or parked binding', async () => {
    const m = await boot()
    const { ticket } = await m.accept('验证 dropBinding 立即落盘')
    await m.idle(m.h)
    const assignmentId = m.h.store.tickets.get(ticket)!.assignments[0]!.id
    const execPath = join(m.home, 'superagent', 'executor.json')

    // Confirm the parked binding is persisted on disk before dropBinding.
    const before = JSON.parse(readFileSync(execPath, 'utf8')) as {
      bindings?: Array<{ assignmentId?: string }>
      parked?: Array<{ assignmentId?: string }>
    }
    expect([...(before.bindings ?? []), ...(before.parked ?? [])].map(b => b.assignmentId)).toContain(assignmentId)

    // Calling dropBinding removes the binding in memory and immediately persists executor.json.
    m.h.executor.dropBinding(assignmentId)
    expect(m.h.executor.list().map(b => b.assignmentId)).not.toContain(assignmentId)
    const after = JSON.parse(readFileSync(execPath, 'utf8')) as {
      bindings?: Array<{ assignmentId?: string }>
      parked?: Array<{ assignmentId?: string }>
    }
    expect([...(after.bindings ?? []), ...(after.parked ?? [])].map(b => b.assignmentId)).not.toContain(assignmentId)
    await m.h.stop()
  })
})
