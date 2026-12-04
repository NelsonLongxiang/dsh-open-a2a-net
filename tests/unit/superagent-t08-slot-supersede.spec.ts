// @vitest-environment node
/**
 * #965 T08 (补充设计 v1):
 * - Rule A: host-verifiable delivery slot release (bound to ticket/assignment/run + persisted ready report & PR follow +
 *   fail-closed quietness refusing unknown turn state), separate slot projection, and restart idempotency.
 * - End-to-end run-generation isolation across official local & remote entrypoints (both un-attributed and stale-run
 *   callbacks reconcile-only after T08 consumption on same-ticket rework and same-member reuse).
 * - Rule B: single authoritative commit point (`committed-pending-reconcile` -> `completed`), scheduling blocked until
 *   alignment converges, pre-commit rollback, post-commit interruption / boot-failure / completion-save-failure recovery,
 *   and owner-proof HTTP gating.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { runOf } from '../../src/superagent/host/executor.ts'
import { superagentRunFromEvents, superagentRunFromMessage } from '../../src/superagent/session-reads.ts'
import { registerSuperagentTools } from '../../src/superagent/host/tools.ts'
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
  memberTurn?: (member: string) => { quiet: boolean; text: string } | undefined
  workspaceOf?: (member: string) => string | undefined
  runPrepare?: (command: string, cwd: string, env: Readonly<Record<string, string>>, timeoutMs: number) => Promise<{ ok: boolean; output: string }>
  prepare?: { command: string; timeoutMs: number }
  autoStart?: boolean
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
    ...(opts.workspaceOf !== undefined ? { workspaceOf: opts.workspaceOf } : {}),
    ...(opts.runPrepare !== undefined ? { runPrepare: opts.runPrepare } : {}),
  } as never)
  if (opts.home === undefined) {
    expect(h.saveSettings({
      canvas: 'team',
      router: 'session-r',
      ...(opts.repos !== undefined ? { repos: opts.repos } : {}),
      ...(opts.prepare !== undefined ? { prepare: opts.prepare } : {}),
    }, () => true, presetOf)).toMatchObject({ ok: true })
  }
  if (opts.autoStart !== false) h.start()
  const accept = (title: string, extra: Record<string, unknown> = {}): string => {
    const triggerId = (h.request(title) as { triggerId: string }).triggerId
    h.pass()
    const res = routeItem(h, { trigger_id: triggerId, kind: 'accept', title, scope: 's', reason: 'r', ...extra } as never) as { ok?: boolean; ticket_id: string }
    expect(res.ok).toBe(true)
    return res.ticket_id
  }
  const waitBound = async (member: string, ticketId: string) => {
    await vi.waitFor(() => {
      const b = h.executor.bindingOf(member)
      expect(b?.ticketId).toBe(ticketId)
      expect(b?.card).toBeUndefined()
    })
    return h.executor.bindingOf(member)!
  }
  return { h, home, delivered, accept, waitBound }
}

function recordFormalDelivery(h: Awaited<ReturnType<typeof makeTeam>>['h'], member: string, ticketId: string, run?: string, round: 'review' | 'merge' = 'review') {
  return h.report(member, {
    state: 'ready',
    summary: 'PR #42 reviewed and ready',
    deliveryEvidence: {
      head: COMPLETE_EVIDENCE.head,
      base: COMPLETE_EVIDENCE.base,
      tree: COMPLETE_EVIDENCE.tree,
      verdict: COMPLETE_EVIDENCE.verdict,
      cleanup: true,
      round,
    },
  }, ticketId, PR_URL, run)
}

describe('#965 T08: verifiable delivery slot release, end-to-end generation isolation, and authoritative supersede recovery', () => {
  it('Acceptance 1 & 5: verifies persisted formal delivery + PR follow + same-run evidence + fail-closed unknown quietness, preserves open ticket/PR, and launches next queued ticket', async () => {
    let turnState: { quiet: boolean; text: string } | undefined = undefined
    const m = await makeTeam({
      local: ['session-r', 'session-m1'],
      memberTurn: () => turnState,
    })
    const t1 = m.accept('review-pr-42')
    const b1 = await m.waitBound('session-m1', t1)
    const run1 = runOf(b1)
    const t2 = m.accept('next-queued-ticket')
    expect(m.h.executor.queued().map(q => q.ticketId)).toEqual([t2])

    // 1. Omitting assignmentId or run is refused.
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-missing-assign',
      ticketId: t1,
      assignmentId: '',
      run: run1,
      reason: 'missing assignment',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: false, code: 'assignment-required' })
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-missing-run',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: '',
      reason: 'missing run',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: false, code: 'run-required' })

    // 2. Without a host-persisted formal ready report & PR follow witness, release is refused even with complete-looking evidence!
    turnState = { quiet: true, text: '' }
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-no-report',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      reason: 'no formal report yet',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: false, code: 'unverified-delivery' })
    expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t1)

    // Record host-persisted formal ready report + PR follow + delivery witness on run1.
    expect(recordFormalDelivery(m.h, 'session-m1', t1, run1)).toMatchObject({ ok: true, ticketId: t1 })

    // 3. Mismatched PR / head SHA against host-persisted witness is refused!
    // 3. A bare ready+PR report WITHOUT complete same-run deliveryEvidence or WITHOUT formal review/merge round fails closed!
    turnState = { quiet: true, text: '' }
    expect(m.h.report('session-m1', { state: 'ready', summary: 'bare ready without delivery witness' }, t1, PR_URL, run1)).toMatchObject({ ok: true })
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-missing-round',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      reason: 'bare ready report lacks round & witness',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: false, code: 'not-review-or-merge-round' })
    expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t1)

    // Report with cleanup:false fails closed (`unverified-delivery`, missing:['cleanup'])!
    expect(m.h.report('session-m1', {
      state: 'ready',
      summary: 'not cleaned up yet',
      deliveryEvidence: { head: COMPLETE_EVIDENCE.head, base: COMPLETE_EVIDENCE.base, tree: COMPLETE_EVIDENCE.tree, verdict: COMPLETE_EVIDENCE.verdict, cleanup: false, round: 'review' },
    }, t1, PR_URL, run1)).toMatchObject({ ok: true })
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-missing-cleanup',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      reason: 'witness says cleanup=false',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: false, code: 'unverified-delivery', missing: ['cleanup'] })

    // Persist complete formal delivery via host report (verifying originTriggerId + roundKind + full witness).
    expect(recordFormalDelivery(m.h, 'session-m1', t1, run1, 'review')).toMatchObject({ ok: true })
    expect(m.h.executor.runDeliveryWitnessOf(run1)).toMatchObject({
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      originSource: 'workbench',
      roundKind: 'review',
      pullId: 'org/repo#42',
      head: COMPLETE_EVIDENCE.head,
      base: COMPLETE_EVIDENCE.base,
      tree: COMPLETE_EVIDENCE.tree,
      verdict: COMPLETE_EVIDENCE.verdict,
      cleanup: true,
    })
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-wrong-pr',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      reason: 'wrong PR',
      actor: 'browser-owner',
      evidence: { ...COMPLETE_EVIDENCE, pr: 'https://github.com/org/repo/pull/999' },
    })).toMatchObject({ ok: false, code: 'unverified-delivery' })
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-wrong-head',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      reason: 'forged head sha',
      actor: 'browser-owner',
      evidence: { ...COMPLETE_EVIDENCE, head: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    })).toMatchObject({ ok: false, code: 'evidence-mismatch' })

    // 4. Unknown turn state (`memberTurn() === undefined`) fails closed (`turn-state-unknown`)!
    turnState = undefined
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-unknown-turn',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      reason: 'turn unknown',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: false, code: 'turn-state-unknown' })
    expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t1)

    // 5. Active background jobs (`quiet: false`) fails closed (`background-jobs-active`)!
    turnState = { quiet: false, text: '' }
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-bg',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      reason: 'jobs still running',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: false, code: 'background-jobs-active' })
    expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t1)

    // 6. Incomplete evidence returns exact missing items.
    turnState = { quiet: true, text: '' }
    const incomplete = m.h.releaseDeliveredSlot({
      operationId: 'op-incomplete',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      reason: 'missing proof',
      actor: 'browser-owner',
      evidence: { pr: 'not-a-pr-url', head: 'not-a-sha', base: 'next/0.8', cleanup: false },
    })
    expect(incomplete).toMatchObject({ ok: false, code: 'incomplete-evidence' })
    expect((incomplete as { missing: string[] }).missing).toEqual(expect.arrayContaining(['pr', 'head', 'tree', 'verdict', 'cleanup']))

    // 7. Verified quiet turn + matching host-persisted delivery succeeds, keeps ticket/PR open, and launches t2!
    const released = m.h.releaseDeliveredSlot({
      operationId: 'op-release-42',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      reason: 'formal review complete, waiting on external merge',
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
        status: 'completed',
        ticketId: t1,
        assignmentId: b1.assignmentId,
        run: run1,
        member: 'session-m1',
        actor: 'browser-owner',
        approval: 'card-42',
        evidence: COMPLETE_EVIDENCE,
      },
    })
    await m.waitBound('session-m1', t2)
    // Open business ticket & PR follow preserved; roster loadOf stays backward-compatible.
    const openT1 = m.h.store.tickets.get(t1)!
    expect(openT1.ended).toBeUndefined()
    expect(openT1.follows?.some(f => !f.closed && f.own === true && f.thread === 'github:org/repo#42')).toBe(true)
    expect(m.h.executor.slotStateOf('session-m1').parkedTickets).toEqual([
      expect.objectContaining({ ticketId: t1, run: run1, deliveryReleased: true }),
    ])
    expect(m.h.executor.loadOf('session-m1').active).toBe(2)

    // Replay same operationId -> idempotent; different operationId on consumed run -> refused.
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-release-42',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      reason: 'duplicate',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: true, released: false, idempotent: true })
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-release-42-second',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      reason: 'double release',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: false, code: 'run-already-consumed' })
    await m.h.stop()
  })

  it('Acceptance 2 & 3: end-to-end generation isolation across official entrypoints (both un-attributed AND stale-run callbacks/reports reconcile-only on same-member reuse & same-ticket rework)', async () => {
    const m = await makeTeam({ local: ['session-r', 'session-m1'] })
    const t1 = m.accept('ticket-rework')
    const b1 = await m.waitBound('session-m1', t1)
    const run1 = runOf(b1)
    expect(recordFormalDelivery(m.h, 'session-m1', t1, run1)).toMatchObject({ ok: true })
    const t2 = m.accept('ticket-second')

    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-rel-iso',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      reason: 'first delivery done',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: true, released: true })

    // Same-member reuse: t2 launches on session-m1 with run2.
    const b2 = await m.waitBound('session-m1', t2)
    const run2 = runOf(b2)
    expect(run2).not.toBe(run1)

    // Un-attributed official entrypoint calls (no run passed!) MUST reconcile-only and NEVER mutate t2's binding, report, or slot!
    expect(m.h.report('session-m1', { state: 'failed', summary: 'unattributed late report' })).toMatchObject({ ok: true, stale: true, reconciled: true })
    expect(m.h.report('session-m1', { state: 'failed', summary: 'unattributed late report naming t2' }, t2)).toMatchObject({ ok: true, stale: true, reconciled: true })
    m.h.memberIdle('session-m1')
    m.h.memberFailed('session-m1', new Error('unattributed late error'))
    m.h.memberClaimed('session-m1')

    // Stale-run official entrypoint calls (old run1) ALSO reconcile-only!
    expect(m.h.report('session-m1', { state: 'failed', summary: 'stale run1 report' }, t1, undefined, run1)).toMatchObject({ ok: true, stale: true, reconciled: true })
    m.h.memberIdle('session-m1', run1)
    m.h.memberFailed('session-m1', new Error('stale run1 error'), run1)

    // t2 binding and report are 100% untouched; attributed report on run2 succeeds!
    expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t2)
    expect(runOf(m.h.executor.bindingOf('session-m1')!)).toBe(run2)
    expect(m.h.store.tickets.get(t2)?.assignments[0]?.report).toBeUndefined()
    expect(m.h.report('session-m1', { state: 'progress', summary: 'valid run2 progress' }, t2, undefined, run2)).toMatchObject({ ok: true, ticketId: t2 })
    expect(m.h.store.tickets.get(t2)?.assignments[0]?.report?.summary).toBe('valid run2 progress')

    // Finish t2 -> status reads do NOT falsely wake parked t1.
    m.h.engine.stopTicket(t2, 'done')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-m1')).toBeUndefined() })
    expect((m.h.state() as { executor: { slots: Array<{ member: string; executionSlotsUsed: number }> } }).executor.slots.find(s => s.member === 'session-m1')?.executionSlotsUsed).toBe(0)
    expect(m.h.executor.bindingOf('session-m1')).toBeUndefined()

    // Genuine rework wakes t1 on a brand-new run generation (run3).
    m.h.engine.note(t1, 'PR review requested rework')
    const b3 = await m.waitBound('session-m1', t1)
    const run3 = runOf(b3)
    expect(run3).not.toBe(run1)
    expect(run3).not.toBe(run2)

    // Same-ticket reuse: BOTH un-attributed AND stale-run1 calls through official host entrypoints reconcile-only!
    expect(m.h.report('session-m1', { state: 'failed', summary: 'unattributed rework race' }, t1)).toMatchObject({ ok: true, stale: true, reconciled: true })
    expect(m.h.report('session-m1', { state: 'failed', summary: 'stale run1 on rework' }, t1, undefined, run1)).toMatchObject({ ok: true, stale: true, reconciled: true })
    m.h.memberIdle('session-m1')
    m.h.memberIdle('session-m1', run1)
    m.h.memberFailed('session-m1', new Error('unattributed rework err'))
    expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t1)
    expect(runOf(m.h.executor.bindingOf('session-m1')!)).toBe(run3)

    // Attributed report on run3 succeeds normally.
    expect(m.h.report('session-m1', { state: 'progress', summary: 'working on run3 rework' }, t1, undefined, run3)).toMatchObject({ ok: true, ticketId: t1 })
    expect(m.h.store.tickets.get(t1)?.assignments[0]?.report?.summary).toBe('working on run3 rework')

    // Remote served-member: assignedWork embeds run in delivered card text and NEVER backfills un-attributed events from "last received run".
    const signedPosts: Array<{ path: string; body: Record<string, unknown> }> = []
    const remoteDelivered: string[] = []
    const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
    const servedHome = mkdtempSync(join(tmpdir(), 'sa-t08-served-'))
    const served = new SuperagentHost({
      canvasTeam: () => undefined,
      home: servedHome,
      logger: { info: () => {}, warn: () => {} },
      deliverToSession: (_id: string, text: string) => { remoteDelivered.push(text); return true },
      interval: () => () => {},
      memberTurn: () => ({ quiet: true, text: '' }),
      sessionName: (id: string) => id,
      localSessionOf: (handle: string) => handle === 'dsh/m-remote' ? 'session-remote' : undefined,
      handleOf: (id: string) => id === 'session-remote' ? 'dsh/m-remote' : id,
      signedPost: async (_url: string, path: string, body: Record<string, unknown>) => {
        signedPosts.push({ path, body })
        return { ok: true }
      },
    } as never)
    expect(served.serveTeam({ url: 'http://team-host', canvas: 'dsh/canvas/team', key: 'team-key' }, ['session-remote'], () => true)).toEqual({ ok: true })
    expect(served.assignedWork('assign', 'dsh/m-remote', 'team-key', '[superagent assignment] ticket t-rem «Remote»', 'remote-run-9')).toEqual({ ok: true })
    // Delivered card embeds run: remote-run-9 so the session binds it only when claimed into a turn.
    expect(remoteDelivered[0]).toContain('run: remote-run-9')
    const claimedRemote = superagentRunFromMessage(remoteDelivered[0])
    expect(claimedRemote).toEqual({ ticketId: 't-rem', run: 'remote-run-9' })
    // Un-attributed calls MUST NOT be backfilled with 'remote-run-9'!
    await served.forwardReport('session-remote', { state: 'progress', summary: 'unattributed remote progress' })
    served.memberIdle('session-remote')
    served.memberFailed('session-remote', new Error('unattributed remote err'))
    expect(signedPosts).toHaveLength(3)
    for (const post of signedPosts) {
      expect((post.body.report as Record<string, unknown>).run_id).toBeUndefined()
    }
    // Event-bound calls (carrying run extracted at claim/turn time) DO carry run_id: 'remote-run-9'!
    signedPosts.length = 0
    await served.forwardReport('session-remote', { state: 'progress', summary: 'attributed remote progress', run_id: claimedRemote!.run })
    served.memberIdle('session-remote', claimedRemote!.run)
    served.memberFailed('session-remote', new Error('attributed remote err'), claimedRemote!.run)
    expect(signedPosts).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: '/a2a/superagent-team', body: expect.objectContaining({ op: 'report', report: expect.objectContaining({ run_id: 'remote-run-9' }) }) }),
      expect.objectContaining({ path: '/a2a/superagent-team', body: expect.objectContaining({ op: 'idle', report: expect.objectContaining({ run_id: 'remote-run-9' }) }) }),
      expect.objectContaining({ path: '/a2a/superagent-team', body: expect.objectContaining({ op: 'error', report: expect.objectContaining({ run_id: 'remote-run-9' }) }) }),
    ]))
    await served.stop()
    await m.h.stop()
  })

  it('Formal tool (a2a_ticket_report) + local session events bind actual execution run end-to-end across same-member reuse and same-ticket rework', async () => {
    const m = await makeTeam({ local: ['session-r', 'session-m1'] })
    const tools = new Map<string, { execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<Record<string, unknown>> }>()
    registerSuperagentTools({ tools: { register: (t: { name: string; execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<Record<string, unknown>> }) => { tools.set(t.name, t) } } } as never, () => m.h)
    const ticketReport = tools.get('a2a_ticket_report')!
    expect(ticketReport).toBeDefined()

    const t1 = m.accept('tool-t1')
    const b1 = await m.waitBound('session-m1', t1)
    const run1 = runOf(b1)
    const card1 = m.delivered.find(d => d.member === 'session-m1' && d.text.includes(`ticket ${t1}`))!.text
    expect(card1).toContain(`run: ${run1}`)

    // Session claims run1 card into its history.
    const sessionEvents: Array<{ type: string; data: { content: Array<{ type: string; text: string }> } }> = [
      { type: 'user/message', data: { content: [{ type: 'text', text: card1 }] } },
    ]
    const agent = { id: 'session-m1', session: { snapshotEvents: () => [...sessionEvents] } }
    const claimed1 = superagentRunFromMessage(card1)!
    expect(claimed1).toEqual({ ticketId: t1, run: run1 })
    m.h.memberClaimed('session-m1', claimed1.run, claimed1.ticketId)

    // Formal a2a_ticket_report (WITHOUT explicit run_id) binds run1 from session events & persists complete delivery_evidence!
    expect(await ticketReport.execute({
      ticket_id: t1,
      state: 'ready',
      summary: 'formal tool ready',
      pull_request: PR_URL,
      delivery_evidence: { head: COMPLETE_EVIDENCE.head, base: COMPLETE_EVIDENCE.base, tree: COMPLETE_EVIDENCE.tree, verdict: COMPLETE_EVIDENCE.verdict, cleanup: true, round: 'review' },
    }, { agent })).toMatchObject({ ok: true, ticketId: t1 })

    const t2 = m.accept('tool-t2')
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-tool-rel',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      reason: 'formal tool delivery verified',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: true, released: true })

    const b2 = await m.waitBound('session-m1', t2)
    const run2 = runOf(b2)
    const card2 = m.delivered.find(d => d.member === 'session-m1' && d.text.includes(`ticket ${t2}`))!.text
    expect(card2).toContain(`run: ${run2}`)

    // BEFORE run2 is claimed into sessionEvents, session still holds only run1 -> stale tool report & idle reconcile-only!
    expect(superagentRunFromEvents(sessionEvents)).toBe(run1)
    expect(await ticketReport.execute({ ticket_id: t1, state: 'failed', summary: 'stale run1 via tool' }, { agent })).toMatchObject({ ok: true, stale: true, reconciled: true })
    m.h.memberIdle('session-m1', superagentRunFromEvents(sessionEvents))
    expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t2)
    expect(runOf(m.h.executor.bindingOf('session-m1')!)).toBe(run2)

    // AFTER run2 card is claimed into sessionEvents, formal a2a_ticket_report (no explicit run_id) works cleanly on t2/run2!
    sessionEvents.push({ type: 'user/message', data: { content: [{ type: 'text', text: card2 }] } })
    const claimed2 = superagentRunFromMessage(card2)!
    m.h.memberClaimed('session-m1', claimed2.run, claimed2.ticketId)
    expect(await ticketReport.execute({ ticket_id: t2, state: 'progress', summary: 't2 run2 progress via tool' }, { agent })).toMatchObject({ ok: true, ticketId: t2 })
    expect(m.h.store.tickets.get(t2)?.assignments[0]?.report?.summary).toBe('t2 run2 progress via tool')

    // Finish t2 and wake t1 for rework (run3); after run3 input card is claimed, formal a2a_ticket_report works cleanly on t1/run3!
    m.h.engine.stopTicket(t2, 'done')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-m1')).toBeUndefined() })
    m.h.engine.note(t1, 'rework requested')
    const b3 = await m.waitBound('session-m1', t1)
    const run3 = runOf(b3)
    const card3 = m.delivered.find(d => d.member === 'session-m1' && d.text.includes(`run: ${run3}`))!.text
    // Before claiming card3, stale report on t1 still resolves run1 -> reconciles-only!
    expect(await ticketReport.execute({ ticket_id: t1, state: 'failed', summary: 'stale pre-claim t1 report' }, { agent })).toMatchObject({ ok: true, stale: true, reconciled: true })
    // Claim card3 -> tool resolves run3 -> succeeds on t1/run3!
    sessionEvents.push({ type: 'user/message', data: { content: [{ type: 'text', text: card3 }] } })
    const claimed3 = superagentRunFromMessage(card3)!
    expect(claimed3).toEqual({ ticketId: t1, run: run3 })
    m.h.memberClaimed('session-m1', claimed3.run, claimed3.ticketId)
    expect(await ticketReport.execute({ ticket_id: t1, state: 'progress', summary: 't1 run3 rework via tool' }, { agent })).toMatchObject({ ok: true, ticketId: t1 })
    expect(m.h.store.tickets.get(t1)?.assignments[0]?.report?.summary).toBe('t1 run3 rework via tool')
    await m.h.stop()
  })

  it('Acceptance 4: rolls back pre-commit delivery-release save failure and recovers idempotently across restart without double-releasing', async () => {
    const m = await makeTeam({ local: ['session-r', 'session-m1'] })
    const t1 = m.accept('ticket-restart')
    const b1 = await m.waitBound('session-m1', t1)
    const run1 = runOf(b1)
    expect(recordFormalDelivery(m.h, 'session-m1', t1, run1)).toMatchObject({ ok: true })

    // Pre-commit save failure rolls back completely.
    const saveSpy = vi.spyOn(m.h.executor as unknown as { save: () => void }, 'save').mockImplementationOnce(() => {
      throw new Error('disk full')
    })
    const failed = m.h.releaseDeliveredSlot({
      operationId: 'op-fail-disk',
      ticketId: t1,
      assignmentId: b1.assignmentId,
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

    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-durable-1',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      reason: 'durable release',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: true, released: true })

    // Simulate torn snapshot where released binding still appeared in bindings alongside consumedRuns.
    const execPath = join(m.home, 'superagent', 'executor.json')
    const disk = JSON.parse(readFileSync(execPath, 'utf8')) as { bindings: unknown[]; parked: unknown[] }
    disk.bindings = [...disk.parked]
    writeFileSync(execPath, JSON.stringify(disk))
    await m.h.stop()

    const m2 = await makeTeam({ home: m.home, local: ['session-r', 'session-m1'] })
    expect(m2.h.executor.bindingOf('session-m1')).toBeUndefined()
    expect(m2.h.executor.slotStateOf('session-m1').parkedTickets).toHaveLength(1)
    expect(m2.h.executor.isRunConsumed(run1)?.kind).toBe('delivery-release')
    expect(m2.h.releaseDeliveredSlot({
      operationId: 'op-durable-1',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      reason: 'post-restart replay',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: true, released: false, idempotent: true })
    await m2.h.stop()
  })

  it('Acceptance 6: Rule B single authoritative commit point, pre-commit rollback, post-commit pending-reconcile scheduling barrier, boot-failure block, completion-save-failure recovery, and repeat recovery', async () => {
    const m = await makeTeam({
      local: ['session-r', 'session-m1', 'session-m2', 'session-obs'],
      observers: ['session-obs'],
      repos: { 'session-m1': 'org/repo-a', 'session-m2': 'org/repo-b' },
    })
    const oldId = m.accept('old-pr-review', { repo: 'org/repo-a' })
    const oldBinding = await m.waitBound('session-m1', oldId)
    const oldRun = runOf(oldBinding)
    expect(m.h.report('session-m1', { state: 'progress', summary: 'initial review notes' }, oldId, undefined, oldRun)).toMatchObject({ ok: true })
    const newId = m.accept('new-pr-review', { repo: 'org/repo-a' })
    const bystander = m.accept('bystander-normal', { repo: 'org/repo-a' })

    // 1. Omitting oldRun, stale oldRun, or unqualified seat is refused with zero mutation.
    expect(m.h.supersedeTicket({
      operationId: 'op-no-run',
      oldTicketId: oldId,
      oldRun: '',
      newTicketId: newId,
      sharedRef: 'org/repo-a#99',
      reason: 'missing run',
      actor: 'browser-owner',
    })).toMatchObject({ ok: false, code: 'old-run-required' })
    expect(m.h.supersedeTicket({
      operationId: 'op-stale-run',
      oldTicketId: oldId,
      oldRun: 'wrong-run',
      newTicketId: newId,
      sharedRef: 'org/repo-a#99',
      reason: 'wrong run',
      actor: 'browser-owner',
    })).toMatchObject({ ok: false, code: 'stale-run' })
    expect(m.h.supersedeTicket({
      operationId: 'op-wrong-repo',
      oldTicketId: oldId,
      oldRun,
      newTicketId: newId,
      sharedRef: 'org/repo-a#99',
      reason: 'wrong repo seat',
      actor: 'browser-owner',
      member: 'session-m2',
    })).toMatchObject({ ok: false, code: 'member-repo-mismatch' })

    // 2. Pre-commit executor.save() failure preserves 100% original state (nothing committed).
    const preSaveSpy = vi.spyOn(m.h.executor as unknown as { save: () => void }, 'save').mockImplementationOnce(() => {
      throw new Error('pre-commit disk full')
    })
    const preFailed = m.h.supersedeTicket({
      operationId: 'op-pre-fail',
      oldTicketId: oldId,
      oldRun,
      newTicketId: newId,
      sharedRef: 'org/repo-a#99',
      reason: 'pre-commit failure',
      actor: 'browser-owner',
      priority: 'priority',
      member: 'session-m1',
    })
    preSaveSpy.mockRestore()
    expect(preFailed).toMatchObject({ ok: false, code: 'storage-error' })
    expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(oldId)
    expect(m.h.executor.hasPendingReconcile()).toBe(false)
    expect(m.h.executor.slotReleaseRecords()).toHaveLength(0)

    // 3. Post-commit interruption: authoritative executor.json commits as `committed-pending-reconcile`, then store.atomic fails!
    // Scheduling MUST stay strictly blocked (`reconcileBlocked: true`, `reason: 'reconcile-blocked'`), ZERO tickets launched!
    const atomicFailSpy = vi.spyOn(m.h.store, 'atomic').mockImplementation(() => {
      throw new Error('ticket store offline')
    })
    const pendingCommit = m.h.supersedeTicket({
      operationId: 'op-sup-authoritative',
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
    expect(pendingCommit).toMatchObject({
      ok: true,
      committed: true,
      status: 'committed-pending-reconcile',
      reconciled: false,
      retry_reconcile: true,
      record: { operationId: 'op-sup-authoritative', status: 'committed-pending-reconcile' },
    })
    // Readback explicitly distinguishes committed-pending-reconcile & blocks all scheduling!
    const stPending = m.h.state() as { executor: { reconcileBlocked: boolean; pendingSupersedes: Array<{ status: string }>; queued: Array<{ ticketId: string; reason: string }> } }
    expect(stPending.executor.reconcileBlocked).toBe(true)
    expect(stPending.executor.pendingSupersedes).toHaveLength(1)
    expect(stPending.executor.queued.every(q => q.reason === 'reconcile-blocked')).toBe(true)
    m.h.executor.launch()
    await new Promise(r => setTimeout(r, 30))
    expect(m.h.executor.bindingOf('session-m1')).toBeUndefined()
    // Starting another supersede while blocked is refused.
    expect(m.h.supersedeTicket({
      operationId: 'op-sup-other',
      oldTicketId: oldId,
      oldRun,
      newTicketId: bystander,
      sharedRef: 'org/repo-a#99',
      reason: 'another while blocked',
      actor: 'browser-owner',
    })).toMatchObject({ ok: false, code: 'reconcile-blocked' })
    atomicFailSpy.mockRestore()
    await m.h.stop()

    // 4. Restart while ticket store STILL fails on boot -> start() MUST keep reconcileBlocked=true and NOT launch any ticket!
    const mBootFail = await makeTeam({
      home: m.home,
      local: ['session-r', 'session-m1', 'session-m2', 'session-obs'],
      observers: ['session-obs'],
      repos: { 'session-m1': 'org/repo-a', 'session-m2': 'org/repo-b' },
      autoStart: false,
    })
    const bootStoreFail = vi.spyOn(mBootFail.h.store, 'atomic').mockImplementation(() => {
      throw new Error('store still down on boot')
    })
    mBootFail.h.start()
    bootStoreFail.mockRestore()
    expect(mBootFail.h.executor.hasPendingReconcile()).toBe(true)
    await new Promise(r => setTimeout(r, 30))
    expect(mBootFail.h.executor.bindingOf('session-m1')).toBeUndefined()

    // 5. Store recovers, oldTicket stops cleanly, BUT `markSupersedeCompleted` save fails -> stays blocked without losing oldTicket stop!
    const completeSaveFail = vi.spyOn(mBootFail.h.executor as unknown as { save: () => void }, 'save').mockImplementationOnce(() => {
      throw new Error('executor save failed on completion mark')
    })
    const halfAligned = mBootFail.h.reconcilePendingSupersedes()
    completeSaveFail.mockRestore()
    expect(halfAligned).toEqual({ reconciled: 0, pending: 1 })
    expect(mBootFail.h.store.tickets.get(oldId)?.ended?.outcome).toBe('stopped')
    expect(mBootFail.h.executor.hasPendingReconcile()).toBe(true)
    expect(mBootFail.h.executor.bindingOf('session-m1')).toBeUndefined()

    // 6. Repeat recovery via idempotent supersedeTicket replay converges to `completed`, preserves old history with zero duplicate notes, unblocks scheduling, and launches newId!
    const converged = mBootFail.h.supersedeTicket({
      operationId: 'op-sup-authoritative',
      oldTicketId: oldId,
      oldRun,
      newTicketId: newId,
      sharedRef: 'org/repo-a#99',
      reason: 'retry after recovery',
      actor: 'browser-owner',
    })
    expect(converged).toMatchObject({
      ok: true,
      idempotent: true,
      committed: true,
      status: 'completed',
      reconciled: true,
      record: { operationId: 'op-sup-authoritative', status: 'completed', reconciledAt: expect.any(String) },
    })
    expect(mBootFail.h.executor.hasPendingReconcile()).toBe(false)
    // Enqueue pending assignments after boot block lifts (as host start/recovery does when unblocked) and verify newId launches!
    const newTicket = mBootFail.h.store.tickets.get(newId)!
    mBootFail.h.executor.start(newTicket, newTicket.assignments.at(-1)!)
    const bNew = await mBootFail.waitBound('session-m1', newId)
    expect(runOf(bNew)).not.toBe(oldRun)
    // Old ticket history preserved cleanly with exactly 1 supersede host note.
    const endedOld = mBootFail.h.store.tickets.get(oldId)!
    expect(endedOld.ended?.outcome).toBe('stopped')
    expect(endedOld.assignments[0]?.report?.summary).toBe('initial review notes')
    expect(endedOld.inputs.filter(i => i.id === 'supersede-notice:op-sup-authoritative')).toHaveLength(1)

    // Repeat recovery call after completion is a clean no-op.
    expect(mBootFail.h.reconcilePendingSupersedes()).toEqual({ reconciled: 0, pending: 0 })
    await mBootFail.h.stop()
  })

  it('HTTP /__dsh_a2a/superagent gates release-slot and supersede behind browserOwnerProof (refuses bare key and scoped delegate, allows full delegate and browser owner)', async () => {
    const m = await makeTeam({ local: ['session-r', 'session-m1'] })
    const t1 = m.accept('http-t1')
    const b1 = await m.waitBound('session-m1', t1)
    const run1 = runOf(b1)
    expect(recordFormalDelivery(m.h, 'session-m1', t1, run1)).toMatchObject({ ok: true })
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
      expect(await post({ action: 'release-slot', operation_id: 'op-http-1', ticket_id: t1, assignment_id: b1.assignmentId, run: run1, reason: 'bare', evidence: COMPLETE_EVIDENCE }, { 'x-api-key': 'k' })).toMatchObject({ status: 403, body: { ok: false, code: 'owner-proof' } })
      expect(await post({ action: 'supersede', operation_id: 'op-http-2', old_ticket_id: t1, old_run: run1, new_ticket_id: t2, shared_ref: 'org/repo#1', reason: 'bare' }, { 'x-api-key': 'k' })).toMatchObject({ status: 403, body: { ok: false, code: 'owner-proof' } })
      expect(await post({ action: 'release-slot', operation_id: 'op-http-1', ticket_id: t1, assignment_id: b1.assignmentId, run: run1, reason: 'scoped', evidence: COMPLETE_EVIDENCE }, { 'x-dsh-owner-delegate': sessionOnly.token })).toMatchObject({ status: 403, body: { ok: false, code: 'owner-delegate-scope' } })
      expect(await post({ action: 'supersede', operation_id: 'op-http-2', old_ticket_id: t1, old_run: run1, new_ticket_id: t2, shared_ref: 'org/repo#1', reason: 'scoped' }, { 'x-dsh-owner-delegate': sessionOnly.token })).toMatchObject({ status: 403, body: { ok: false, code: 'owner-delegate-scope' } })

      const rel = await post({ action: 'release-slot', operation_id: 'op-http-rel', ticket_id: t1, assignment_id: b1.assignmentId, run: run1, reason: 'verified PR review', evidence: COMPLETE_EVIDENCE }, { 'x-dsh-owner-delegate': fullDelegate.token })
      expect(rel).toMatchObject({ status: 200, body: { ok: true, released: true, record: { actor: `delegate:${fullDelegate.id}`, status: 'completed' } } })

      const b2 = await m.waitBound('session-m1', t2)
      const run2 = runOf(b2)
      const t3 = m.accept('http-t3')
      const sup = await post({ action: 'supersede', operation_id: 'op-http-sup', old_ticket_id: t2, old_run: run2, new_ticket_id: t3, shared_ref: 'org/repo#2', reason: 'owner supersedes t2', priority: 'priority' }, { cookie: 'owner=ok' })
      expect(sup).toMatchObject({ status: 200, body: { ok: true, committed: true, status: 'completed', reconciled: true, superseded: true, released_slot: true, record: { actor: 'browser-owner', status: 'completed' } } })
      await m.waitBound('session-m1', t3)
    } finally {
      configureOwnerDelegates(undefined)
      await m.h.stop()
    }
  })

  it('Rule B reconcile barrier suspends ALREADY-ENTERED async launchLoop AND post-prepare dispatch, delivering exactly once after recovery', async () => {
    // Part A: in-flight launchLoop() pauses on Ticket A delivery while supersede enters committed-pending-reconcile ->
    // Ticket A settles cleanly, Ticket B stays suspended until reconcilePendingSupersedes() finishes, then launches ONCE!
    let releaseA: ((ok: boolean) => void) | undefined
    const mA = await makeTeam({
      local: ['session-r', 'session-m1', 'session-m2', 'session-m3'],
      deliver: (_member, text) => {
        if (text.includes('«in-flight-A»') && releaseA === undefined) {
          return new Promise<boolean>(resolve => { releaseA = resolve })
        }
        return true
      },
    })
    try {
      const tOld = mA.accept('old-on-m3', { member: 'session-m3' })
      const bOld = await mA.waitBound('session-m3', tOld)
      const oldRun = runOf(bOld)

      // Accept tA (pauses inside launchLoop on deliver) and tB (waiting behind in the same launchLoop pass).
      const tA = mA.accept('in-flight-A', { member: 'session-m1' })
      const tB = mA.accept('queued-B', { member: 'session-m2' })
      const tNew = mA.accept('replacement-for-old', { member: 'session-m3' })
      await vi.waitFor(() => { expect(releaseA).toBeDefined() })

      // WHILE launchLoop is awaiting tA's delivery, supersede commits committed-pending-reconcile!
      const atomicSpy = vi.spyOn(mA.h.store, 'atomic').mockImplementationOnce(() => { throw new Error('store unavailable mid-launch') })
      expect(mA.h.supersedeTicket({
        operationId: 'op-mid-launch-barrier',
        oldTicketId: tOld,
        oldRun,
        newTicketId: tNew,
        sharedRef: 'org/repo#88',
        reason: 'mid-launch barrier check',
        actor: 'browser-owner',
      })).toMatchObject({ ok: true, committed: true, status: 'committed-pending-reconcile', reconciled: false })
      atomicSpy.mockRestore()
      expect(mA.h.executor.hasPendingReconcile()).toBe(true)

      // Finish tA's in-flight delivery -> tA settles cleanly, while tB MUST remain suspended (NOT dispatched)!
      releaseA!(true)
      await mA.waitBound('session-m1', tA)
      await new Promise(resolve => setTimeout(resolve, 40))
      expect(mA.h.executor.bindingOf('session-m2')).toBeUndefined()
      expect(mA.delivered.filter(d => d.text.includes('«queued-B»'))).toHaveLength(0)

      // Reconcile pending supersede -> barrier lifts -> tB (and tNew) launch EXACTLY ONCE!
      expect(mA.h.reconcilePendingSupersedes()).toEqual({ reconciled: 1, pending: 0 })
      await mA.waitBound('session-m2', tB)
      await mA.waitBound('session-m3', tNew)
      mA.h.executor.launch()
      await new Promise(resolve => setTimeout(resolve, 40))
      expect(mA.delivered.filter(d => d.text.includes('«queued-B»'))).toHaveLength(1)
    } finally {
      await mA.h.stop()
    }

    // Part B: in-flight prepareThenAssign() finishes while supersede is in committed-pending-reconcile ->
    // card delivery is deferred (NOT delivered while blocked), then delivered EXACTLY ONCE after recovery!
    let finishPrepare: ((res: { ok: boolean; output: string }) => void) | undefined
    let prepareCallsM1 = 0
    const mB = await makeTeam({
      local: ['session-r', 'session-m1', 'session-m2'],
      workspaceOf: (id) => `/tmp/ws-${id}`,
      prepare: { command: 'true', timeoutMs: 60_000 },
      runPrepare: (_cmd, _cwd, env) => {
        if (env.SUPERAGENT_MEMBER === 'session-m1') {
          prepareCallsM1 += 1
          return new Promise(resolve => { finishPrepare = resolve })
        }
        return Promise.resolve({ ok: true, output: 'ok' })
      },
    })
    try {
      const tOld = mB.accept('prep-old-m2', { member: 'session-m2' })
      const bOld = await mB.waitBound('session-m2', tOld)
      const oldRun = runOf(bOld)
      const tNew = mB.accept('prep-new-m2', { member: 'session-m2' })

      // tPrep enters prepareThenAssign on session-m1 and awaits runPrepare.
      const tPrep = mB.accept('prepared-ticket', { member: 'session-m1' })
      await vi.waitFor(() => { expect(finishPrepare).toBeDefined() })
      expect(prepareCallsM1).toBe(1)

      // Supersede enters committed-pending-reconcile BEFORE runPrepare finishes.
      const atomicSpy = vi.spyOn(mB.h.store, 'atomic').mockImplementationOnce(() => { throw new Error('store unavailable mid-prepare') })
      expect(mB.h.supersedeTicket({
        operationId: 'op-mid-prep-barrier',
        oldTicketId: tOld,
        oldRun,
        newTicketId: tNew,
        sharedRef: 'org/repo#89',
        reason: 'mid-prepare barrier check',
        actor: 'browser-owner',
      })).toMatchObject({ ok: true, committed: true, status: 'committed-pending-reconcile', reconciled: false })
      atomicSpy.mockRestore()

      // Finish runPrepare while reconcile barrier is active -> MUST NOT deliver card yet!
      finishPrepare!({ ok: true, output: 'ok' })
      await new Promise(resolve => setTimeout(resolve, 40))
      expect(mB.delivered.filter(d => d.text.includes('«prepared-ticket»'))).toHaveLength(0)

      // Reconcile pending supersede -> deferred prepared assignment is delivered EXACTLY ONCE (no re-prepare, no double send)!
      expect(mB.h.reconcilePendingSupersedes()).toEqual({ reconciled: 1, pending: 0 })
      await vi.waitFor(() => {
        expect(mB.delivered.filter(d => d.text.includes('«prepared-ticket»'))).toHaveLength(1)
      })
      mB.h.executor.launch()
      await new Promise(resolve => setTimeout(resolve, 40))
      expect(mB.delivered.filter(d => d.text.includes('«prepared-ticket»'))).toHaveLength(1)
      expect(prepareCallsM1).toBe(1)
    } finally {
      await mB.h.stop()
    }
  })
})
