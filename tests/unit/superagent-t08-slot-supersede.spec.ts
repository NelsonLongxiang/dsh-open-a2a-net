// @vitest-environment node
/**
 * #965 T08 (补充设计 v1): verifiable delivery slot release (Rule A), stale-run callback/report isolation,
 * restart idempotency, real-execution guards, and owner-authorized atomic supersede (Rule B).
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { runOf } from '../../src/superagent/host/executor.ts'
import { OBSERVER_PRESET } from '../../src/superagent/host/role-tools.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'
import { OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { registerSuperagentFaces } from '../../src/faces/superagent.ts'

const PR_URL = 'https://github.com/org/repo/pull/42'
const COMPLETE_EVIDENCE = {
  pr: PR_URL,
  head: '1111111111111111111111111111111111111111',
  base: 'next/0.8',
  tree: '2222222222222222222222222222222222222222',
  verdict: 'review-pass-and-merged',
  cleanup: true,
} as const

async function makeTeam(opts: {
  home?: string
  local?: string[]
  observers?: string[]
  repos?: Record<string, string>
  deliver?: (member: string, text: string) => boolean | Promise<boolean>
  memberTurn?: (member: string) => { quiet: boolean; text: string }
} = {}) {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  const home = opts.home ?? mkdtempSync(join(tmpdir(), 'sa-t08-'))
  const local = opts.local ?? ['session-r', 'session-m1']
  const presetOf = (id: string) => opts.observers?.includes(id) ? OBSERVER_PRESET : undefined
  const delivered: Array<{ member: string; text: string }> = []
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local, remote: [] } : undefined,
    home,
    logger: { info: () => {}, warn: () => {} },
    deliverToSession: (member: string, text: string) => {
      delivered.push({ member, text })
      return opts.deliver ? opts.deliver(member, text) : true
    },
    interval: () => () => {},
    memberTurn: opts.memberTurn ?? (() => ({ quiet: true, text: '' })),
    sessionName: (id: string) => id,
    presetOf,
  } as never)
  if (opts.home === undefined) {
    expect(h.saveSettings({
      canvas: 'team',
      router: 'session-r',
      ...(opts.repos !== undefined ? { repos: opts.repos } : {}),
    }, () => true, presetOf)).toMatchObject({ ok: true })
  }
  h.start()
  const accept = (title: string, extra: Record<string, unknown> = {}): string => {
    const triggerId = (h.request(title) as { triggerId: string }).triggerId
    h.pass()
    const res = routeItem(h, { trigger_id: triggerId, kind: 'accept', title, scope: 's', reason: 'r', ...extra } as never) as { ok?: boolean; ticket_id: string }
    expect(res.ok).toBe(true)
    return res.ticket_id
  }
  return { h, home, delivered, accept }
}

describe('#965 T08: delivery slot release (Rule A), stale-run isolation, and authorized supersede (Rule B)', () => {
  it('Acceptance 1: releases execution slot on verifiable technical delivery, preserves open business ticket, and launches next queued ticket', async () => {
    const m = await makeTeam({ local: ['session-r', 'session-m1'] })
    const t1 = m.accept('review-pr-42')
    await vi.waitFor(() => {
      const b = m.h.executor.bindingOf('session-m1')
      expect(b?.ticketId).toBe(t1)
      expect(b?.card).toBeUndefined()
    })
    const b1 = m.h.executor.bindingOf('session-m1')!
    const run1 = runOf(b1)

    // Record a ready report with PR reference before formal delivery slot release (ticket stays open following PR).
    expect(m.h.report('session-m1', { state: 'ready', summary: 'PR #42 reviewed and ready' }, t1, PR_URL)).toMatchObject({ ok: true, ticketId: t1 })
    const t2 = m.accept('next-queued-ticket')
    expect(m.h.executor.queued().map(q => q.ticketId)).toEqual([t2])

    // Release execution slot with complete verifiable evidence.
    const released = m.h.releaseDeliveredSlot({
      operationId: 'op-release-42',
      ticketId: t1,
      run: run1,
      reason: 'formal review complete, waiting on external merge/follow-up',
      actor: 'browser-owner',
      approval: 'card-42',
      evidence: COMPLETE_EVIDENCE,
    })
    expect(released).toMatchObject({
      ok: true,
      ticket_id: t1,
      released: true,
      idempotent: false,
      record: {
        operationId: 'op-release-42',
        kind: 'delivery-release',
        ticketId: t1,
        assignmentId: b1.assignmentId,
        run: run1,
        member: 'session-m1',
        actor: 'browser-owner',
        approval: 'card-42',
        evidence: COMPLETE_EVIDENCE,
      },
    })

    // Next queued eligible ticket actually starts on the freed execution slot.
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t2) })
    // Business ticket t1 stays open with its mandate & history intact.
    const openT1 = m.h.store.tickets.get(t1)
    expect(openT1?.ended).toBeUndefined()
    expect(openT1?.assignments[0]?.report?.state).toBe('ready')

    // Separate slot projection shows active t2 in execution slot and t1 parked as delivery-released.
    const slot = m.h.executor.slotStateOf('session-m1')
    expect(slot.executionSlotsUsed).toBe(1)
    expect(slot.activeBindings.map(b => b.ticketId)).toEqual([t2])
    expect(slot.parkedTickets).toEqual([
      expect.objectContaining({ ticketId: t1, run: run1, deliveryReleased: true }),
    ])
    // Existing roster loadOf contract remains backward-compatible (counts held running + parked).
    expect(m.h.executor.loadOf('session-m1').active).toBe(2)

    // Idempotent replay with same operationId does NOT release again.
    const replay = m.h.releaseDeliveredSlot({
      operationId: 'op-release-42',
      ticketId: t1,
      run: run1,
      reason: 'duplicate',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })
    expect(replay).toMatchObject({ ok: true, released: false, idempotent: true })
    // Different operationId targeting the same already-consumed run is refused.
    const secondOp = m.h.releaseDeliveredSlot({
      operationId: 'op-release-42-again',
      ticketId: t1,
      run: run1,
      reason: 'double release attempt',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })
    expect(secondOp).toMatchObject({ ok: false, code: 'run-already-consumed' })
    await m.h.stop()
  })

  it('Acceptance 2 & 3: does not falsely wake parked ticket on status reads/stale callbacks; real rework wakes with a fresh run and isolates late old-run callbacks (same-ticket & same-member)', async () => {
    const m = await makeTeam({ local: ['session-r', 'session-m1'] })
    const t1 = m.accept('ticket-rework')
    await vi.waitFor(() => {
      const b = m.h.executor.bindingOf('session-m1')
      expect(b?.ticketId).toBe(t1)
      expect(b?.card).toBeUndefined()
    })
    const run1 = runOf(m.h.executor.bindingOf('session-m1')!)
    expect(m.h.report('session-m1', { state: 'ready', summary: 'first delivery' }, t1, PR_URL)).toMatchObject({ ok: true })

    const t2 = m.accept('ticket-second')
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-rel-1',
      ticketId: t1,
      run: run1,
      reason: 'first delivery done',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: true, released: true })

    // Same-member reuse: t2 starts on session-m1 with run2.
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t2) })
    const run2 = runOf(m.h.executor.bindingOf('session-m1')!)
    expect(run2).not.toBe(run1)

    // Late callbacks/reports from old run1 MUST NOT touch t2 or wake t1!
    expect(m.h.report('session-m1', { state: 'failed', summary: 'late stale failure' }, t1, undefined, run1)).toMatchObject({ ok: true, stale: true, reconciled: true })
    expect(m.h.report('session-m1', { state: 'failed', summary: 'late stale without ticketId' }, undefined, undefined, run1)).toMatchObject({ ok: true, stale: true, reconciled: true })
    // Even without explicit run, reporting on t1 while parked on consumed run1 is reconciled-only.
    expect(m.h.report('session-m1', { state: 'blocked', summary: 'late unrun report on consumed parked run' }, t1)).toMatchObject({ ok: true, stale: true, reconciled: true })
    m.h.executor.memberIdle('session-m1', { quiet: true, text: 'stale idle' }, run1)
    m.h.executor.memberError('session-m1', new Error('stale boom'), run1)
    m.h.executor.memberRead('session-m1', run1)

    // t2 binding and report are completely untouched; t1 report stays 'ready'.
    expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t2)
    expect(runOf(m.h.executor.bindingOf('session-m1')!)).toBe(run2)
    expect(m.h.store.tickets.get(t2)?.assignments[0]?.report).toBeUndefined()
    expect(m.h.store.tickets.get(t1)?.assignments[0]?.report?.state).toBe('ready')

    // Finish t2 so session-m1 is free; status reads do NOT falsely wake parked t1.
    m.h.engine.stopTicket(t2, 'done')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-m1')).toBeUndefined() })
    const st = m.h.state() as { executor: { slots: Array<{ member: string; executionSlotsUsed: number; parkedTickets: Array<{ ticketId: string }> }> } }
    expect(st.executor.slots.find(s => s.member === 'session-m1')).toMatchObject({
      executionSlotsUsed: 0,
      parkedTickets: [expect.objectContaining({ ticketId: t1 })],
    })
    expect(m.h.executor.bindingOf('session-m1')).toBeUndefined()

    // Genuine rework input arrives on t1 -> t1 wakes up with a brand-new run generation (run3).
    m.h.engine.note(t1, 'PR review requested a fix on edge case')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t1) })
    const run3 = runOf(m.h.executor.bindingOf('session-m1')!)
    expect(run3).not.toBe(run1)
    expect(run3).not.toBe(run2)

    // Same-ticket reuse: late callbacks/reports carrying old run1 MUST NOT overwrite or settle run3!
    expect(m.h.report('session-m1', { state: 'failed', summary: 'ancient run1 report' }, t1, undefined, run1)).toMatchObject({ ok: true, stale: true, reconciled: true })
    m.h.executor.memberIdle('session-m1', { quiet: true, text: 'ancient run1 idle' }, run1)
    m.h.executor.memberError('session-m1', new Error('ancient run1 error'), run1)
    expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t1)
    expect(runOf(m.h.executor.bindingOf('session-m1')!)).toBe(run3)
    // Current run3 report succeeds normally.
    expect(m.h.report('session-m1', { state: 'progress', summary: 'working on rework' }, t1, undefined, run3)).toMatchObject({ ok: true, ticketId: t1 })
    expect(m.h.store.tickets.get(t1)?.assignments[0]?.report?.summary).toBe('working on rework')
    await m.h.stop()
  })

  it('Acceptance 4: rolls back on save failure and recovers idempotently across restart without double-releasing', async () => {
    const m = await makeTeam({ local: ['session-r', 'session-m1'] })
    const t1 = m.accept('ticket-restart')
    await vi.waitFor(() => {
      const b = m.h.executor.bindingOf('session-m1')
      expect(b?.ticketId).toBe(t1)
      expect(b?.card).toBeUndefined()
    })
    const run1 = runOf(m.h.executor.bindingOf('session-m1')!)

    // Simulate executor.json write failure -> full rollback, zero half-commit.
    const saveSpy = vi.spyOn(m.h.executor as unknown as { save: () => void }, 'save').mockImplementation(() => {
      throw new Error('disk full')
    })
    const failed = m.h.releaseDeliveredSlot({
      operationId: 'op-fail-disk',
      ticketId: t1,
      run: run1,
      reason: 'should roll back',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })
    saveSpy.mockRestore()
    expect(failed).toMatchObject({ ok: false, code: 'storage-error' })
    expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t1)
    expect(m.h.executor.isRunConsumed(run1)).toBeUndefined()
    expect(m.h.executor.slotReleaseRecords()).toHaveLength(0)

    // Succeed durably, then simulate a crash/restart where a stale active binding still lingered in executor.json.
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-durable-1',
      ticketId: t1,
      run: run1,
      reason: 'durable release',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: true, released: true })

    const execPath = join(m.home, 'superagent', 'executor.json')
    const disk = JSON.parse(readFileSync(execPath, 'utf8')) as { bindings: unknown[]; parked: unknown[] }
    // Simulate a torn snapshot where the released binding still appears in bindings alongside consumedRuns.
    disk.bindings = [...disk.parked]
    writeFileSync(execPath, JSON.stringify(disk))
    await m.h.stop()

    const m2 = await makeTeam({ home: m.home, local: ['session-r', 'session-m1'] })
    // Recovery idempotently moved the consumed binding out of active bindings into parked without duplicating.
    expect(m2.h.executor.bindingOf('session-m1')).toBeUndefined()
    expect(m2.h.executor.slotStateOf('session-m1').parkedTickets).toHaveLength(1)
    expect(m2.h.executor.isRunConsumed(run1)?.kind).toBe('delivery-release')
    // Replay after restart with same operationId is strictly idempotent.
    expect(m2.h.releaseDeliveredSlot({
      operationId: 'op-durable-1',
      ticketId: t1,
      run: run1,
      reason: 'post-restart replay',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: true, released: false, idempotent: true })
    await m2.h.stop()
  })

  it('Acceptance 5: refuses slot release on incomplete evidence, background jobs, in-flight inputs/cards, and preserves agent-cannot-end', async () => {
    let quiet = false
    const m = await makeTeam({
      local: ['session-r', 'session-m1'],
      memberTurn: () => ({ quiet, text: '' }),
    })
    const t1 = m.accept('active-work')
    await vi.waitFor(() => {
      const b = m.h.executor.bindingOf('session-m1')
      expect(b?.ticketId).toBe(t1)
      expect(b?.card).toBeUndefined()
    })
    const run1 = runOf(m.h.executor.bindingOf('session-m1')!)

    // 1. Background jobs running (turn.quiet === false) -> refused.
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-bg',
      ticketId: t1,
      run: run1,
      reason: 'premature release',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: false, code: 'background-jobs-active' })
    expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t1)

    // 2. Quiet turn, but missing evidence fields -> refused with exact missing list.
    quiet = true
    const incomplete = m.h.releaseDeliveredSlot({
      operationId: 'op-incomplete',
      ticketId: t1,
      run: run1,
      reason: 'missing proof',
      actor: 'browser-owner',
      evidence: { pr: 'org/repo#42', head: '', base: 'next/0.8', cleanup: false },
    })
    expect(incomplete).toMatchObject({ ok: false, code: 'incomplete-evidence' })
    expect((incomplete as { missing: string[] }).missing).toEqual(expect.arrayContaining(['head', 'tree', 'verdict', 'cleanup']))
    expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t1)

    // 3. Undelivered inputs on ticket -> refused (inputs-in-flight).
    const ticketObj = m.h.store.tickets.get(t1)!
    ticketObj.undelivered.push('pending-input-1')
    m.h.store.tickets.save(ticketObj)
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-undelivered',
      ticketId: t1,
      run: run1,
      reason: 'has pending input',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: false, code: 'inputs-in-flight' })
    ticketObj.undelivered.length = 0
    m.h.store.tickets.save(ticketObj)

    // 4. Existing agent-cannot-end guard remains intact.
    const tAgent = m.h.store.tickets.get(t1)!
    tAgent.inputs.push({ id: 'tr-agent', kind: 'trigger', triggerId: 'tr-1', human: false, deliveredTo: tAgent.assignments[0]!.id, at: m.h.now(), readAt: m.h.now() } as never)
    m.h.store.tickets.save(tAgent)
    expect(m.h.report('session-m1', { state: 'dropped', summary: 'agent told me to drop' }, t1)).toMatchObject({ ok: false, code: 'agent-cannot-end' })
    await m.h.stop()
  })

  it('Acceptance 6: authorized atomic supersede retires old run once, preserves history, launches replacement, is idempotent, rolls back on error, and rejects unauthorized/stale/ineligible requests', async () => {
    const m = await makeTeam({
      local: ['session-r', 'session-m1', 'session-m2', 'session-obs'],
      observers: ['session-obs'],
      repos: { 'session-m1': 'org/repo-a', 'session-m2': 'org/repo-b' },
    })
    const oldId = m.accept('old-pr-review', { repo: 'org/repo-a' })
    await vi.waitFor(() => {
      const b = m.h.executor.bindingOf('session-m1')
      expect(b?.ticketId).toBe(oldId)
      expect(b?.card).toBeUndefined()
    })
    const oldRun = runOf(m.h.executor.bindingOf('session-m1')!)
    expect(m.h.report('session-m1', { state: 'progress', summary: 'initial review notes' }, oldId)).toMatchObject({ ok: true })

    const newId = m.accept('new-pr-review', { repo: 'org/repo-a' })
    const bystander = m.accept('bystander-normal', { repo: 'org/repo-a' })
    expect(m.h.executor.queued().map(q => q.ticketId)).toEqual([newId, bystander])

    // Plain note does NOT trigger supersede.
    m.h.engine.note(oldId, `supersede with ${newId}`)
    expect(m.h.store.tickets.get(oldId)?.ended).toBeUndefined()
    // Clear undelivered note so supersede pre-check tests focus on explicit refusals.
    const oldObj = m.h.store.tickets.get(oldId)!
    oldObj.undelivered.length = 0
    m.h.store.tickets.save(oldObj)

    // 1. Stale oldRun -> refused, zero mutation.
    expect(m.h.supersedeTicket({
      operationId: 'op-sup-stale',
      oldTicketId: oldId,
      oldRun: 'wrong-run-generation',
      newTicketId: newId,
      sharedRef: 'org/repo-a#99',
      reason: 'stale run check',
      actor: 'browser-owner',
    })).toMatchObject({ ok: false, code: 'stale-run' })
    expect(m.h.store.tickets.get(oldId)?.ended).toBeUndefined()

    // 2. Unqualified seat (observer / wrong repo) -> refused, zero mutation.
    expect(m.h.supersedeTicket({
      operationId: 'op-sup-obs',
      oldTicketId: oldId,
      oldRun,
      newTicketId: newId,
      sharedRef: 'org/repo-a#99',
      reason: 'observer not qualified',
      actor: 'browser-owner',
      member: 'session-obs',
    })).toMatchObject({ ok: false, code: 'member' })
    expect(m.h.supersedeTicket({
      operationId: 'op-sup-wrong-repo',
      oldTicketId: oldId,
      oldRun,
      newTicketId: newId,
      sharedRef: 'org/repo-a#99',
      reason: 'wrong repo seat',
      actor: 'browser-owner',
      member: 'session-m2',
    })).toMatchObject({ ok: false, code: 'member-repo-mismatch' })

    // 3. Store commit failure rolls back executor commit -> ZERO half-commit!
    const atomicSpy = vi.spyOn(m.h.store, 'atomic').mockImplementationOnce(() => {
      throw new Error('store write failed')
    })
    const storeFailed = m.h.supersedeTicket({
      operationId: 'op-sup-rollback',
      oldTicketId: oldId,
      oldRun,
      newTicketId: newId,
      sharedRef: 'org/repo-a#99',
      reason: 'store failure rollback',
      actor: 'browser-owner',
      priority: 'priority',
      member: 'session-m1',
    })
    atomicSpy.mockRestore()
    expect(storeFailed).toMatchObject({ ok: false, code: 'storage-error' })
    expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(oldId)
    expect(m.h.executor.isRunConsumed(oldRun)).toBeUndefined()
    expect(m.h.executor.slotReleaseRecords()).toHaveLength(0)
    expect(m.h.executor.priorityOf(newId)).toBe('normal')
    expect(m.h.store.tickets.get(oldId)?.ended).toBeUndefined()

    // 4. Authorized atomic supersede succeeds: retires oldId, keeps history, launches newId on freed slot.
    const ok = m.h.supersedeTicket({
      operationId: 'op-sup-1',
      oldTicketId: oldId,
      oldRun,
      newTicketId: newId,
      sharedRef: 'org/repo-a#99',
      reason: 'owner replaced superseded review ticket',
      actor: 'browser-owner',
      approval: 'card-sup-99',
      priority: 'priority',
      member: 'session-m1',
    })
    expect(ok).toMatchObject({
      ok: true,
      superseded: true,
      idempotent: false,
      released_slot: true,
      old_ticket_id: oldId,
      new_ticket_id: newId,
      record: {
        operationId: 'op-sup-1',
        kind: 'supersede',
        ticketId: oldId,
        run: oldRun,
        member: 'session-m1',
        actor: 'browser-owner',
        approval: 'card-sup-99',
        supersededBy: { ticketId: newId, sharedRef: 'org/repo-a#99', member: 'session-m1', priority: 'priority' },
      },
    })

    // Old ticket history is preserved (ended as stopped, original progress report still readable).
    const endedOld = m.h.store.tickets.get(oldId)!
    expect(endedOld.ended?.outcome).toBe('stopped')
    expect(endedOld.assignments[0]?.report?.summary).toBe('initial review notes')
    // Replacement ticket actually launches on the freed seat with a new run.
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(newId) })
    const newRun = runOf(m.h.executor.bindingOf('session-m1')!)
    expect(newRun).not.toBe(oldRun)

    // 5. Idempotent replay with same operationId -> no double slot release.
    expect(m.h.supersedeTicket({
      operationId: 'op-sup-1',
      oldTicketId: oldId,
      oldRun,
      newTicketId: newId,
      sharedRef: 'org/repo-a#99',
      reason: 'duplicate retry',
      actor: 'browser-owner',
    })).toMatchObject({ ok: true, idempotent: true, superseded: false, released_slot: false })

    // 6. Late report/callback from retired oldRun is isolated and never touches newId.
    expect(m.h.report('session-m1', { state: 'failed', summary: 'stale old run report' }, oldId, undefined, oldRun)).toMatchObject({ ok: true, stale: true, reconciled: true })
    m.h.executor.memberIdle('session-m1', { quiet: true, text: 'stale old idle' }, oldRun)
    expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(newId)
    expect(runOf(m.h.executor.bindingOf('session-m1')!)).toBe(newRun)
    await m.h.stop()
  })

  it('HTTP /__dsh_a2a/superagent gates release-slot and supersede behind browserOwnerProof (refuses bare key and scoped delegate, allows full delegate and browser owner)', async () => {
    const m = await makeTeam({ local: ['session-r', 'session-m1'] })
    const t1 = m.accept('http-t1')
    await vi.waitFor(() => {
      const b = m.h.executor.bindingOf('session-m1')
      expect(b?.ticketId).toBe(t1)
      expect(b?.card).toBeUndefined()
    })
    const run1 = runOf(m.h.executor.bindingOf('session-m1')!)
    const t2 = m.accept('http-t2')

    const delegatesDir = mkdtempSync(join(tmpdir(), 'sa-t08-delegates-'))
    const storePath = join(delegatesDir, 'delegates.json')
    const io = {
      read: (p: string) => existsSync(p) ? readFileSync(p, 'utf8') : undefined,
      write: (p: string, text: string) => writeFileSync(p, text, 'utf8'),
      now: () => new Date(),
    }
    const fullIssued = issueOwnerDelegate(storePath, 'ops-owner-cli', 7, { ...io, random: () => ({ id: 'del-full', token: 'dshod_full_token' }) })
    const scopedIssued = issueOwnerDelegate(storePath, 'scoped-session-cli', 7, { ...io, random: () => ({ id: 'del-scoped', token: 'dshod_scoped_token' }) }, ['session.read', 'session.prompt'])
    const fullDelegate = { id: fullIssued.record.id, token: fullIssued.token }
    const sessionOnly = { id: scopedIssued.record.id, token: scopedIssued.token }
    const delegates = new OwnerDelegates(storePath, join(delegatesDir, 'audit.jsonl'))
    configureOwnerDelegates(delegates)

    let routeHandler: ((req: IncomingMessage, res: ServerResponse) => void) | undefined
    const webServer = {
      register: (spec: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) => {
        if (spec.path === '/__dsh_a2a/superagent') routeHandler = spec.handler
        return () => {}
      },
    }
    const connection = {
      browserPeer: { id: 'browser-owner' },
      admit: (req: Pick<IncomingMessage, 'headers'>) => (
        req.headers.cookie === 'owner=ok' ? { peer: { id: 'browser-owner' } } : { peer: { id: 'api-key-peer' } }
      ),
    }
    const ctx = {
      effect: (fn: () => unknown) => { fn() },
      get: (name: string) => name === 'connection' ? connection : undefined,
    }
    registerSuperagentFaces(webServer as never, {
      ctx: ctx as never,
      config: {} as never,
      superagentHost: m.h,
      superagentTeams: { get: () => m.h } as never,
      controlRoute: handler => handler,
      readJsonBody: (req, _res, use) => {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => use(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
      },
      recordActivity: () => {},
      routeTrunk: async () => ({}),
      sessionNodes: new Map(),
      sessionPresetOf: () => undefined,
      sessionTeamOf: () => '',
      joinedSessions: { has: () => true },
      archivedSessionFilter: () => undefined,
      verifyOriginClaim: async () => ({ ok: false, reason: 'none' }) as never,
      fetchPeerCard: async () => undefined,
      peerStore: { list: () => [] },
      cardCache: new Map(),
      ownCanvasFingerprint: 'fp',
      peerAdmissionLinkState: () => ({ link: 'stranger', verified: false }),
      blobStore: {} as never,
    })

    const post = async (body: Record<string, unknown>, headers: Record<string, string> = {}) => {
      const req = new EventEmitter() as IncomingMessage
      req.method = 'POST'
      req.url = '/__dsh_a2a/superagent'
      req.headers = headers
      let status = 0
      let payload = ''
      const res = {
        writeHead: (code: number) => { status = code; return res },
        end: (data?: string) => { payload = data ?? '' },
      } as unknown as ServerResponse
      routeHandler!(req, res)
      req.emit('data', Buffer.from(JSON.stringify(body)))
      req.emit('end')
      return { status, body: JSON.parse(payload) as Record<string, unknown> }
    }

    try {
      // Bare control key refused for both release-slot and supersede.
      expect(await post({ action: 'release-slot', operation_id: 'op-http-1', ticket_id: t1, run: run1, reason: 'bare', evidence: COMPLETE_EVIDENCE }, { 'x-api-key': 'k' })).toMatchObject({ status: 403, body: { ok: false, code: 'owner-proof' } })
      expect(await post({ action: 'supersede', operation_id: 'op-http-2', old_ticket_id: t1, old_run: run1, new_ticket_id: t2, shared_ref: 'org/repo#1', reason: 'bare' }, { 'x-api-key': 'k' })).toMatchObject({ status: 403, body: { ok: false, code: 'owner-proof' } })

      // Session-only scoped delegate refused for both actions.
      expect(await post({ action: 'release-slot', operation_id: 'op-http-1', ticket_id: t1, run: run1, reason: 'scoped', evidence: COMPLETE_EVIDENCE }, { 'x-dsh-owner-delegate': sessionOnly.token })).toMatchObject({ status: 403, body: { ok: false, code: 'owner-delegate-scope' } })
      expect(await post({ action: 'supersede', operation_id: 'op-http-2', old_ticket_id: t1, old_run: run1, new_ticket_id: t2, shared_ref: 'org/repo#1', reason: 'scoped' }, { 'x-dsh-owner-delegate': sessionOnly.token })).toMatchObject({ status: 403, body: { ok: false, code: 'owner-delegate-scope' } })

      // Full owner delegate succeeds for release-slot.
      const rel = await post({ action: 'release-slot', operation_id: 'op-http-rel', ticket_id: t1, run: run1, reason: 'verified PR review', evidence: COMPLETE_EVIDENCE }, { 'x-dsh-owner-delegate': fullDelegate.token })
      expect(rel).toMatchObject({ status: 200, body: { ok: true, released: true, record: { actor: `delegate:${fullDelegate.id}` } } })

      // t2 launches on freed slot; wait until its assignment card settles before owner supersedes t2 with t3.
      await vi.waitFor(() => {
        const b = m.h.executor.bindingOf('session-m1')
        expect(b?.ticketId).toBe(t2)
        expect(b?.card).toBeUndefined()
      })
      const run2 = runOf(m.h.executor.bindingOf('session-m1')!)
      const t3 = m.accept('http-t3')
      const sup = await post({ action: 'supersede', operation_id: 'op-http-sup', old_ticket_id: t2, old_run: run2, new_ticket_id: t3, shared_ref: 'org/repo#2', reason: 'owner supersedes t2', priority: 'priority' }, { cookie: 'owner=ok' })
      expect(sup).toMatchObject({ status: 200, body: { ok: true, superseded: true, released_slot: true, record: { actor: 'browser-owner' } } })
      await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t3) })
    } finally {
      configureOwnerDelegates(undefined)
      await m.h.stop()
    }
  })
})
