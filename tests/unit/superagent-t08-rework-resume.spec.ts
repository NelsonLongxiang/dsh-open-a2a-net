// @vitest-environment node
/**
 * #965 T08 Acceptance 3 (返修接续):
 * Dedicated pure-test coverage closing the UNKNOWN gap noted in #965#issuecomment-7465744498:
 * - After verifiable delivery slot release parks ticket t1:
 *   1. Status-only reads, ticks/passes, idempotent release replays, stale run1 callbacks,
 *      and unauthorized/refused inputs (non-observer note, malformed answer) NEVER wake a new run.
 *   2. A legitimate new input (owner note via `answer()`, or router/observer note via `noteAs()`)
 *      wakes parked t1 on a brand-new run EXACTLY ONCE, without duplicate launches across
 *      subsequent `pass()`/`launch()`/`tick()` calls.
 *   3. If the member is currently running another ticket t2 when legitimate rework arrives on
 *      parked t1, t2 is never preempted; t1 waits once and resumes on a brand-new run once t2 ends.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runOf } from '../../src/superagent/host/executor.ts'
import { OBSERVER_PRESET } from '../../src/superagent/host/role-tools.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { routeItem, registerSuperagentTools } from '../../src/superagent/host/tools.ts'

const PR_URL = 'https://github.com/org/repo/pull/965'
const PR_THREAD = 'github:org/repo#965'
const HEAD_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const BASE_SHA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const TREE_SHA = 'cccccccccccccccccccccccccccccccccccccccc'
const EVIDENCE = {
  pr: PR_URL,
  head: HEAD_SHA,
  base: BASE_SHA,
  tree: TREE_SHA,
  verdict: 'PASS',
  cleanup: true,
} as const

async function setupReleasedTicket(opts: { withQueuedT2?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'sa-965-rework-'))
  const ws = mkdtempSync(join(tmpdir(), 'sa-965-rework-ws-'))
  const local = ['session-r', 'session-o', 'session-m1']
  const presetOf = (id: string) => id === 'session-o' ? OBSERVER_PRESET : undefined
  let seq = 0
  const delivered: Array<{ member: string; text: string; messageId: string; ticketId?: string; run?: string; kind?: string }> = []

  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local, remote: [] } : undefined,
    home,
    logger: { info: () => {}, warn: () => {} },
    deliverToSession: (member: string, text: string, meta?: { ticketId: string; run?: string; kind: 'assign' | 'input' | 'stop' }) => {
      const messageId = `rework-msg-${String(++seq)}`
      delivered.push({ member, text, messageId, ...(meta !== undefined ? { ticketId: meta.ticketId, run: meta.run, kind: meta.kind } : {}) })
      return { ok: true, messageId }
    },
    interval: () => () => {},
    memberTurn: () => ({ quiet: true, text: '' }),
    sessionName: (id: string) => id,
    presetOf,
    workspaceOf: () => ws,
  } as never)
  expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true, presetOf)).toMatchObject({ ok: true })
  h.start()

  const accept = (title: string): string => {
    const triggerId = (h.request(title) as { triggerId: string }).triggerId
    h.pass()
    const res = routeItem(h, { trigger_id: triggerId, kind: 'accept', title, scope: 's', reason: 'r' } as never) as { ok?: boolean; ticket_id: string }
    expect(res.ok).toBe(true)
    return res.ticket_id
  }
  const waitBound = async (member: string, ticketId: string) => {
    await vi.waitFor(() => {
      const b = h.executor.bindingOf(member)
      expect(b?.ticketId).toBe(ticketId)
      expect(b?.card).toBeUndefined()
      expect(b?.deferredAssign).toBeUndefined()
    })
    return h.executor.bindingOf(member)!
  }

  const t1 = accept('t08-rework-ticket-1')
  const b1 = await waitBound('session-m1', t1)
  const run1 = runOf(b1)
  const t2 = opts.withQueuedT2 ? accept('t08-rework-ticket-2') : undefined

  // Record host-verifiable delivery evidence and release the slot so t1 is parked open.
  expect(h.report('session-m1', {
    state: 'ready',
    summary: 'PR #965 ready',
    deliveryEvidence: { head: HEAD_SHA, base: BASE_SHA, tree: TREE_SHA, verdict: 'PASS' },
  }, t1, PR_URL, run1)).toMatchObject({ ok: true })
  const reviews = (h as unknown as { reviews: { records: Record<string, unknown>; save: () => void } }).reviews
  reviews.records[PR_THREAD] = {
    thread: PR_THREAD,
    ticketId: t1,
    head: HEAD_SHA,
    task: `rev-${t1}`,
    reviewer: 'peer-rev/11223344',
    at: '2026-12-06T00:00:00.000Z',
    verdict: { pass: true, checked: 'verified', text: `verdict: PASS head: ${HEAD_SHA}`, at: '2026-12-06T00:01:00.000Z' },
  }
  reviews.save()
  h.executor.recordHostPrObservation({
    ticketId: t1,
    thread: PR_THREAD,
    head: HEAD_SHA,
    base: BASE_SHA,
    tree: TREE_SHA,
    merged: false,
    observedAt: '2026-12-06T00:00:30.000Z',
  })

  expect(h.releaseDeliveredSlot({
    operationId: 'op-release-t1',
    ticketId: t1,
    assignmentId: b1.assignmentId,
    run: run1,
    reason: 'formal delivery verified',
    actor: 'browser-owner',
    evidence: EVIDENCE,
  })).toMatchObject({ ok: true, released: true })

  return { h, t1, b1, run1, t2, delivered, waitBound }
}

const flushAsync = async () => {
  await Promise.resolve()
  await new Promise((r) => setTimeout(r, 25))
}

describe('#965 T08 Acceptance 3: rework resume on delivery-released parked ticket', () => {
  it('status-only reads, duplicate release replays, stale callbacks, and unauthorized inputs never wake a parked ticket; one legitimate owner input wakes a brand-new run exactly once', async () => {
    const { h, t1, b1, run1, delivered, waitBound } = await setupReleasedTicket()
    try {
      expect(h.executor.bindingOf('session-m1')).toBeUndefined()
      const slotsUsed = () => (h.state() as { executor: { slots: Array<{ member: string; executionSlotsUsed: number }> } })
        .executor.slots.find(s => s.member === 'session-m1')?.executionSlotsUsed ?? -1
      expect(slotsUsed()).toBe(0)

      const tools = new Map<string, { execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<Record<string, unknown>> }>()
      registerSuperagentTools(
        { tools: { register: (t: { name: string; execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<Record<string, unknown>> }) => tools.set(t.name, t) } } as never,
        () => h,
      )
      const ticketRead = tools.get('a2a_ticket_read')!
      const routerRead = tools.get('superagent_read')!
      const deliveriesBefore = delivered.length

      // 1. Status-only reads & periodic passes/ticks must NOT wake parked t1.
      expect(await ticketRead.execute({ kind: 'mine' }, { agent: { id: 'session-m1' } })).toMatchObject({ ok: true })
      expect(await ticketRead.execute({ kind: 'team' }, { agent: { id: 'session-o' } })).toMatchObject({ ok: true })
      expect(await routerRead.execute({ kind: 'ticket', ticket_id: t1 }, { agent: { id: 'session-r' } })).toMatchObject({ ok: true })
      h.state()
      h.health()
      h.pass()
      h.executor.launch()
      h.executor.tick()

      // 2. Idempotent duplicate release replay & stale run1 / unattributed callbacks must NOT wake parked t1.
      expect(h.releaseDeliveredSlot({
        operationId: 'op-release-t1',
        ticketId: t1,
        assignmentId: b1.assignmentId,
        run: run1,
        reason: 'formal delivery verified',
        actor: 'browser-owner',
        evidence: EVIDENCE,
      })).toMatchObject({ ok: true, idempotent: true, released: false })
      expect(h.report('session-m1', { state: 'progress', summary: 'stale run1 ping' }, t1, undefined, run1)).toMatchObject({ ok: true, stale: true, reconciled: true })
      expect(h.report('session-m1', { state: 'progress', summary: 'unattributed ping' }, t1)).toMatchObject({ ok: true, stale: true, reconciled: true })

      // 3. Unauthorized / invalid inputs must be refused and must NOT wake parked t1.
      expect(h.observerNote('session-m1', t1, 'member forging observer note')).toMatchObject({ ok: false, code: 'not-observer' })
      expect(h.observerNote('outsider', t1, 'outsider forging observer note')).toMatchObject({ ok: false, code: 'not-observer' })
      expect(h.answer(t1, '   ')).toMatchObject({ ok: false, code: 'text' })
      expect(h.answer(t1, '', 'o1')).toMatchObject({ ok: false, code: 'no-question' })

      // Verify zero wake and zero new deliveries across all noise above (after async delivery settle).
      await flushAsync()
      expect(h.executor.soleParkedOf('session-m1')?.ticketId).toBe(t1)
      expect(runOf(h.executor.soleParkedOf('session-m1')!)).toBe(run1)
      expect(h.executor.bindingOf('session-m1')).toBeUndefined()
      expect(slotsUsed()).toBe(0)
      expect(delivered.length).toBe(deliveriesBefore)

      // 4. Legitimate owner rework input wakes parked t1 on a brand-new run EXACTLY ONCE.
      expect(h.answer(t1, '评审判 FAIL，请按必改项返修并补单测')).toMatchObject({ ok: true, noted: true, ticketId: t1 })
      const b2 = await waitBound('session-m1', t1)
      const run2 = runOf(b2)
      expect(run2).not.toBe(run1)
      const wakeDeliveries = delivered.slice(deliveriesBefore).filter(d => d.ticketId === t1 && d.run === run2)
      expect(wakeDeliveries).toHaveLength(1)
      expect(wakeDeliveries[0]!.text).toContain('评审判 FAIL，请按必改项返修并补单测')
      expect(slotsUsed()).toBe(1)

      // Subsequent passes/launches/ticks must NOT spawn a duplicate run or duplicate delivery.
      h.pass()
      h.executor.launch()
      h.executor.tick()
      await flushAsync()
      expect(h.executor.soleParkedOf('session-m1')).toBeUndefined()
      expect(slotsUsed()).toBe(1)
      expect(runOf(h.executor.bindingOf('session-m1')!)).toBe(run2)
      expect(delivered.slice(deliveriesBefore).filter(d => d.ticketId === t1)).toHaveLength(1)
    } finally {
      await h.stop()
    }
  })

  it('rework input arriving while the member runs t2 queues t1 without preempting t2, then resumes t1 once on a brand-new run after t2 finishes', async () => {
    const { h, t1, run1, t2, delivered, waitBound } = await setupReleasedTicket({ withQueuedT2: true })
    try {
      const b2 = await waitBound('session-m1', t2!)
      const run2 = runOf(b2)
      expect(run2).not.toBe(run1)
      const deliveriesBeforeRework = delivered.length

      const slotsUsed = () => (h.state() as { executor: { slots: Array<{ member: string; executionSlotsUsed: number }> } })
        .executor.slots.find(s => s.member === 'session-m1')?.executionSlotsUsed ?? -1
      // Legitimate observer rework note on parked t1 while session-m1 is actively working on t2:
      // MUST NOT preempt t2 (verify after async queueMicrotask delivery settle, parked retention, and active slot count = 1)!
      expect(h.observerNote('session-o', t1, '复核发现边界缺口，t2 完成后请返修')).toMatchObject({ ok: true, ticketId: t1 })
      h.pass()
      h.executor.launch()
      await flushAsync()
      expect(slotsUsed()).toBe(1)
      expect(h.executor.soleParkedOf('session-m1')?.ticketId).toBe(t1)
      expect(runOf(h.executor.soleParkedOf('session-m1')!)).toBe(run1)
      expect(h.executor.bindingOf('session-m1')?.ticketId).toBe(t2)
      expect(runOf(h.executor.bindingOf('session-m1')!)).toBe(run2)
      expect(delivered.slice(deliveriesBeforeRework).filter(d => d.ticketId === t1)).toHaveLength(0)

      // Finish t2 -> t1 resumes EXACTLY ONCE on a brand-new run3 (distinct from run1 and run2).
      h.engine.stopTicket(t2!, 't2 completed')
      const b3 = await waitBound('session-m1', t1)
      const run3 = runOf(b3)
      expect(run3).not.toBe(run1)
      expect(run3).not.toBe(run2)
      const t1ResumeDeliveries = delivered.slice(deliveriesBeforeRework).filter(d => d.ticketId === t1 && d.run === run3)
      expect(t1ResumeDeliveries).toHaveLength(1)
      expect(t1ResumeDeliveries[0]!.text).toContain('复核发现边界缺口')

      // Extra passes/launches do not double-deliver t1.
      h.pass()
      h.executor.launch()
      await flushAsync()
      expect(slotsUsed()).toBe(1)
      expect(h.executor.soleParkedOf('session-m1')).toBeUndefined()
      expect(delivered.slice(deliveriesBeforeRework).filter(d => d.ticketId === t1)).toHaveLength(1)
    } finally {
      await h.stop()
    }
  })
})
