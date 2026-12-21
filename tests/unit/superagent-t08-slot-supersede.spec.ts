// @vitest-environment node
/**
 * #965 T08 (补充设计 v1):
 * - Rule A: host-verifiable delivery slot release — origin trigger + PR follow + host-verified formal review verdict
 *   (distinguishing host-verified PASS/FAIL from missing/unverified verdicts) or host-observed merge + host-verified
 *   workspace cleanup (never member self-report) + fail-closed quietness, separate slot projection, and restart idempotency.
 * - End-to-end host-owned active-turn run attribution across official local & served-remote entrypoints (messageId ->
 *   inbox claim -> activeTurnRun -> consumed on turn end; zero session-history guessing, zero manual run_id cheating).
 * - Rule B: single authoritative commit point (`committed-pending-reconcile` -> `completed`), scheduling & deferred-prepare
 *   reconcile barriers, durable deferred card delivery (`not-sent` never dropped, `confirmed`, `unknown` on throw/crash
 *   never auto-replayed), and owner-proof HTTP gating.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { runOf } from '../../src/superagent/host/executor.ts'
import { registerSuperagentTools } from '../../src/superagent/host/tools.ts'
import { OBSERVER_PRESET } from '../../src/superagent/host/role-tools.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'
import { OwnerDelegates, issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { registerSuperagentFaces } from '../../src/faces/superagent.ts'

const PR_URL = 'https://github.com/org/repo/pull/42'
const PR_THREAD = 'github:org/repo#42'
const HEAD_SHA = '1111111111111111111111111111111111111111'
const BASE_SHA = '4444444444444444444444444444444444444444'
const TREE_SHA = '2222222222222222222222222222222222222222'
const COMPLETE_EVIDENCE = {
  pr: PR_URL,
  head: HEAD_SHA,
  base: BASE_SHA,
  tree: TREE_SHA,
  verdict: 'PASS',
  cleanup: true,
} as const

async function makeTeam(opts: {
  home?: string
  local?: string[]
  observers?: string[]
  repos?: Record<string, string>
  reviewer?: string
  deliver?: (member: string, text: string, meta?: { ticketId: string; run?: string; kind: 'assign' | 'input' | 'stop' }) => boolean | { ok: boolean; messageId?: string } | Promise<boolean>
  memberTurn?: (member: string) => { quiet: boolean; text: string } | undefined
  workspaceOf?: (member: string) => string | undefined
  verifyCleanup?: (input: { ticketId: string; assignmentId: string; run: string; member: string; workspace?: string; worktreeName: string }) => { verified: boolean; reason?: string; checkedAt?: string }
  runPrepare?: (command: string, cwd: string, env: Readonly<Record<string, string>>, timeoutMs: number) => Promise<{ ok: boolean; output: string }>
  prepare?: { command: string; timeoutMs: number }
  autoStart?: boolean
} = {}) {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  const home = opts.home ?? mkdtempSync(join(tmpdir(), 'sa-t08-'))
  const defaultWs = mkdtempSync(join(tmpdir(), 'sa-t08-ws-'))
  const local = opts.local ?? ['session-r', 'session-m1']
  const presetOf = (id: string) => opts.observers?.includes(id) ? OBSERVER_PRESET : undefined
  let msgSeq = 0
  const delivered: Array<{ member: string; text: string; messageId: string; ticketId?: string; run?: string; kind?: string }> = []
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local, remote: [] } : undefined,
    home,
    logger: { info: () => {}, warn: () => {} },
    deliverToSession: (member: string, text: string, meta?: { ticketId: string; run?: string; kind: 'assign' | 'input' | 'stop' }) => {
      const messageId = `host-msg-${String(++msgSeq)}`
      delivered.push({ member, text, messageId, ...(meta !== undefined ? { ticketId: meta.ticketId, run: meta.run, kind: meta.kind } : {}) })
      if (opts.deliver) {
        const res = opts.deliver(member, text, meta)
        if (typeof res === 'boolean') return res ? { ok: true, messageId } : false
        return res
      }
      return { ok: true, messageId }
    },
    interval: () => () => {},
    memberTurn: opts.memberTurn ?? (() => ({ quiet: true, text: '' })),
    sessionName: (id: string) => id,
    presetOf,
    workspaceOf: opts.workspaceOf ?? (() => defaultWs),
    ...(opts.verifyCleanup !== undefined ? { verifyCleanup: opts.verifyCleanup } : {}),
    ...(opts.runPrepare !== undefined ? { runPrepare: opts.runPrepare } : {}),
  } as never)
  if (opts.home === undefined) {
    expect(h.saveSettings({
      canvas: 'team',
      router: 'session-r',
      ...(opts.reviewer !== undefined ? { reviewer: opts.reviewer } : {}),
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
      expect(b?.deferredAssign).toBeUndefined()
    })
    return h.executor.bindingOf(member)!
  }
  return { h, home, defaultWs, delivered, accept, waitBound }
}

function recordReportCoordinates(
  h: Awaited<ReturnType<typeof makeTeam>>['h'],
  member: string,
  ticketId: string,
  verdict = 'PASS',
  run?: string,
) {
  return h.report(member, {
    state: 'ready',
    summary: `PR #42 formal result (${verdict})`,
    deliveryEvidence: {
      head: HEAD_SHA,
      base: COMPLETE_EVIDENCE.base,
      tree: TREE_SHA,
      verdict,
    },
  }, ticketId, PR_URL, run)
}

/** Seed a host-persisted ReviewRecord in `h.reviews` (and matching host PR head/base/tree observation unless omitted). */
function seedHostReview(
  h: Awaited<ReturnType<typeof makeTeam>>['h'],
  opts: {
    ticketId: string
    thread?: string
    head?: string
    base?: string
    tree?: string
    task?: string
    seedPrObs?: boolean
    verdict?: { pass: boolean; checked: 'verified' | 'reference' | 'unverified'; text?: string; at?: string }
  },
) {
  const thread = opts.thread ?? PR_THREAD
  const reviews = (h as unknown as { reviews: { records: Record<string, unknown>; save: () => void } }).reviews
  reviews.records[thread] = {
    thread,
    ticketId: opts.ticketId,
    head: opts.head ?? HEAD_SHA,
    task: opts.task ?? `rev-${opts.ticketId}`,
    reviewer: 'peer-reviewer/11223344',
    at: '2026-12-04T00:00:00.000Z',
    ...(opts.verdict !== undefined ? {
      verdict: {
        pass: opts.verdict.pass,
        checked: opts.verdict.checked,
        text: opts.verdict.text ?? `verdict: ${opts.verdict.pass ? 'PASS' : 'FAIL'} head: ${opts.head ?? HEAD_SHA}`,
        at: opts.verdict.at ?? '2026-12-04T00:05:00.000Z',
      },
    } : {}),
  }
  reviews.save()
  if (opts.seedPrObs !== false) {
    h.executor.recordHostPrObservation({
      ticketId: opts.ticketId,
      thread,
      head: opts.head ?? HEAD_SHA,
      base: opts.base ?? BASE_SHA,
      tree: opts.tree ?? TREE_SHA,
      merged: false,
      observedAt: '2026-12-04T00:04:00.000Z',
    })
  }
}

describe('#965 T08: host-verified delivery slot release, host-bound active-turn run isolation, and durable supersede recovery', () => {
  it('Acceptance 1 & 5: requires host-verified review/merge result & host-verified cleanup (refuses member self-report, unverified verdict, uncleaned worktree), allows verified FAIL (Rule A), preserves open ticket/PR, and launches next ticket', async () => {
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

    // Create the ticket's worktree directory on disk so cleanup is genuinely NOT done yet!
    const wtName = m.h.store.tickets.get(t1)!.execution?.name ?? t1
    const wtDir = join(m.defaultWs, '.worktrees', wtName)
    mkdirSync(wtDir, { recursive: true })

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

    // 2. Without a persisted ready report & PR follow witness, release is refused.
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

    // 3. Member self-report alone (NO host PR observation, NO host review record) MUST fail closed (`unverified-delivery`)!
    expect(recordReportCoordinates(m.h, 'session-m1', t1, 'PASS', run1)).toMatchObject({ ok: true })
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-no-pr-obs',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      reason: 'no host PR head/base/tree observation yet',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: false, code: 'unverified-delivery', missing: ['head', 'base', 'tree'] })
    expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t1)

    // 3b. Verified review verdict WITHOUT host PR head/base/tree observation (or missing tree/base) MUST fail closed and keep old binding!
    seedHostReview(m.h, { ticketId: t1, seedPrObs: false, verdict: { pass: true, checked: 'verified' } })
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-review-without-obs',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      reason: 'review verdict without PR head/base/tree observation',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: false, code: 'unverified-delivery', missing: ['head', 'base', 'tree'] })
    m.h.executor.recordHostPrObservation({
      ticketId: t1,
      thread: PR_THREAD,
      head: HEAD_SHA,
      base: BASE_SHA,
      merged: false,
      observedAt: '2026-12-04T00:03:00.000Z',
    })
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-obs-missing-tree',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      reason: 'PR observation missing tree',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: false, code: 'unverified-delivery', missing: ['tree'] })
    // Mismatched tree in PR observation MUST also refuse (`evidence-mismatch`) and keep old binding!
    m.h.executor.recordHostPrObservation({
      ticketId: t1,
      thread: PR_THREAD,
      head: HEAD_SHA,
      base: BASE_SHA,
      tree: '9999999999999999999999999999999999999999',
      merged: false,
      observedAt: '2026-12-04T00:03:30.000Z',
    })
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-obs-wrong-tree',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      reason: 'PR observation tree mismatch',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: false, code: 'evidence-mismatch' })
    expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t1)

    // 4. Host review record WITHOUT verified verdict (`checked: 'reference'` or `'unverified'`) MUST also fail closed (`unverified-result`)!
    seedHostReview(m.h, { ticketId: t1, verdict: { pass: false, checked: 'reference', text: 'looks okay maybe' } })
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-ref-verdict',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      reason: 'reference-only note is not verified',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: false, code: 'unverified-result', missing: ['verdict'] })
    seedHostReview(m.h, { ticketId: t1, verdict: { pass: false, checked: 'unverified', text: 'verdict: PASS head: 0000000' } })
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-unverified-verdict',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      reason: 'unverified verdict is not verified',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: false, code: 'unverified-result', missing: ['verdict'] })

    // 5. Host review record has verified PASS, BUT `.worktrees/<name>` STILL EXISTS on disk -> MUST fail closed (`cleanup-unverified`)!
    seedHostReview(m.h, { ticketId: t1, verdict: { pass: true, checked: 'verified' } })
    expect(m.h.releaseDeliveredSlot({
      operationId: 'op-dirty-worktree',
      ticketId: t1,
      assignmentId: b1.assignmentId,
      run: run1,
      reason: 'worktree still present on disk',
      actor: 'browser-owner',
      evidence: COMPLETE_EVIDENCE,
    })).toMatchObject({ ok: false, code: 'cleanup-unverified', missing: ['cleanup'] })
    expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t1)

    // Remove the worktree directory -> host disk check now verifies cleanup!
    rmSync(wtDir, { recursive: true, force: true })

    // 6. Mismatched PR / head / verdict against host-verified records is refused.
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

    // 7. Unknown turn state (`undefined`) and active background jobs (`quiet: false`) fail closed!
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

    // 8. Incomplete evidence returns exact missing items.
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

    // 9. Host-verified PASS + real worktree removed + quiet turn SUCCEEDS, preserves open ticket/PR, and launches t2!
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
        evidence: expect.objectContaining({
          ...COMPLETE_EVIDENCE,
          roundKind: 'review',
          reviewTask: `rev-${t1}`,
        }),
      },
    })
    await m.waitBound('session-m1', t2)
    const openT1 = m.h.store.tickets.get(t1)!
    expect(openT1.ended).toBeUndefined()
    expect(openT1.follows?.some(f => !f.closed && f.own === true && f.thread === PR_THREAD)).toBe(true)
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

    // 10. T08 Rule A: Verified FAIL verdict IS a valid formal delivery (distinct from missing/unverified result),
    //     while claiming PASS against a verified FAIL is refused, and missing workspace+verifier fails closed!
    const mFail = await makeTeam({ local: ['session-r', 'session-m1'] })
    const tf = mFail.accept('review-fail-verdict')
    const bf = await mFail.waitBound('session-m1', tf)
    const runf = runOf(bf)
    const tNext = mFail.accept('after-verified-fail')
    expect(recordReportCoordinates(mFail.h, 'session-m1', tf, 'FAIL', runf)).toMatchObject({ ok: true })
    seedHostReview(mFail.h, { ticketId: tf, verdict: { pass: false, checked: 'verified' } })

    // Claiming PASS against host-verified FAIL is refused.
    expect(mFail.h.releaseDeliveredSlot({
      operationId: 'op-fail-claimed-pass',
      ticketId: tf,
      assignmentId: bf.assignmentId,
      run: runf,
      reason: 'wrong verdict claim',
      actor: 'browser-owner',
      evidence: { ...COMPLETE_EVIDENCE, verdict: 'PASS' },
    })).toMatchObject({ ok: false, code: 'evidence-mismatch' })

    // Matching host-verified FAIL SUCCEEDS and frees the slot for tNext!
    expect(mFail.h.releaseDeliveredSlot({
      operationId: 'op-verified-fail-ok',
      ticketId: tf,
      assignmentId: bf.assignmentId,
      run: runf,
      reason: 'formal FAIL verdict delivered, handed back to business owner',
      actor: 'browser-owner',
      evidence: { ...COMPLETE_EVIDENCE, verdict: 'FAIL' },
    })).toMatchObject({
      ok: true,
      released: true,
      record: { evidence: expect.objectContaining({ verdict: 'FAIL', roundKind: 'review' }) },
    })
    await mFail.waitBound('session-m1', tNext)
    await mFail.h.stop()

    // 11. Host-observed PR merge (`merged: true`) authorizes a formal merge round (`verdict: 'MERGED'`),
    //     and missing workspace + missing verifyCleanup fails closed (`cleanup-unverified`).
    const mNoWs = await makeTeam({
      local: ['session-r', 'session-m1'],
      workspaceOf: () => undefined,
    })
    const tm = mNoWs.accept('formal-merge-round')
    const bm = await mNoWs.waitBound('session-m1', tm)
    const runm = runOf(bm)
    expect(recordReportCoordinates(mNoWs.h, 'session-m1', tm, 'MERGED', runm)).toMatchObject({ ok: true })
    mNoWs.h.executor.recordHostPrObservation({
      ticketId: tm,
      thread: PR_THREAD,
      head: HEAD_SHA,
      base: BASE_SHA,
      tree: TREE_SHA,
      merged: true,
      mergeCommitSha: '3333333333333333333333333333333333333333',
      observedAt: '2026-12-04T00:10:00.000Z',
    })
    expect(mNoWs.h.releaseDeliveredSlot({
      operationId: 'op-merge-no-ws',
      ticketId: tm,
      assignmentId: bm.assignmentId,
      run: runm,
      reason: 'cannot verify cleanup without workspace or hook',
      actor: 'browser-owner',
      evidence: { ...COMPLETE_EVIDENCE, verdict: 'MERGED' },
    })).toMatchObject({ ok: false, code: 'cleanup-unverified', missing: ['cleanup'] })
    await mNoWs.h.stop()

    // 12. Real PrFollower GitHub API path populates head + base + tree into hostPrObservations and unlocks verified slot release!
    const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
    const { routeItem } = await import('../../src/superagent/host/tools.ts')
    const pfHome = mkdtempSync(join(tmpdir(), 'sa-t08-pf-'))
    const pfWs = mkdtempSync(join(tmpdir(), 'sa-t08-pf-ws-'))
    const MERGE_SHA = '5555555555555555555555555555555555555555'
    const pfHost = new SuperagentHost({
      canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m1'], remote: [] } : undefined,
      home: pfHome,
      logger: { info: () => {}, warn: () => {} },
      deliverToSession: () => ({ ok: true, messageId: 'pf-msg-1' }),
      interval: () => () => {},
      memberTurn: () => ({ quiet: true, text: '' }),
      sessionName: (id: string) => id,
      workspaceOf: () => pfWs,
      gh: async (args: string[]) => {
        const path = args[1] ?? ''
        if (path === 'repos/org/repo/pulls/42') {
          return JSON.stringify({
            state: 'open',
            merged: false,
            merge_commit_sha: MERGE_SHA,
            head: { sha: HEAD_SHA },
            base: { sha: BASE_SHA, ref: 'next/0.8' },
            html_url: PR_URL,
          })
        }
        if (path === `repos/org/repo/git/commits/${MERGE_SHA}`) {
          return JSON.stringify({ sha: MERGE_SHA, tree: { sha: TREE_SHA } })
        }
        return '[]'
      },
    } as never)
    expect(pfHost.saveSettings({ canvas: 'team', router: 'session-r', repos: { 'session-m1': 'org/repo' } }, () => true)).toMatchObject({ ok: true })
    pfHost.start()
    try {
      const trig = (pfHost.request('pr-follow-tree') as { triggerId: string }).triggerId
      pfHost.pass()
      const tPf = (routeItem(pfHost, { trigger_id: trig, kind: 'accept', title: 'pf-tree', scope: 's', reason: 'r', repo: 'org/repo' }) as { ticket_id: string }).ticket_id
      await vi.waitFor(() => { expect(pfHost.executor.bindingOf('session-m1')?.ticketId).toBe(tPf) })
      const bPf = pfHost.executor.bindingOf('session-m1')!
      const runPf = runOf(bPf)
      expect(recordReportCoordinates(pfHost, 'session-m1', tPf, 'PASS', runPf)).toMatchObject({ ok: true })
      seedHostReview(pfHost, { ticketId: tPf, seedPrObs: false, verdict: { pass: true, checked: 'verified' } })
      // Before PrFollower polls GitHub, PR head/base/tree observation is absent -> refused!
      expect(pfHost.releaseDeliveredSlot({
        operationId: 'op-pf-before-poll',
        ticketId: tPf,
        assignmentId: bPf.assignmentId,
        run: runPf,
        reason: 'before pr-follow poll',
        actor: 'browser-owner',
        evidence: COMPLETE_EVIDENCE,
      })).toMatchObject({ ok: false, code: 'unverified-delivery', missing: ['head', 'base', 'tree'] })
      // Trigger PrFollower poll -> observes head + base + tree from GitHub API!
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_000)
      pfHost.pass()
      nowSpy.mockRestore()
      await vi.waitFor(() => {
        expect(pfHost.executor.hostPrObservationOf(tPf, PR_THREAD)).toMatchObject({
          head: HEAD_SHA,
          base: BASE_SHA,
          tree: TREE_SHA,
        })
      })
      // Now slot release succeeds cleanly using the real PrFollower observation!
      expect(pfHost.releaseDeliveredSlot({
        operationId: 'op-pf-after-poll',
        ticketId: tPf,
        assignmentId: bPf.assignmentId,
        run: runPf,
        reason: 'after real pr-follow head/base/tree observation',
        actor: 'browser-owner',
        evidence: COMPLETE_EVIDENCE,
      })).toMatchObject({ ok: true, released: true })
    } finally {
      await pfHost.stop()
    }
  })

  it('Acceptance 2 & 3: host-owned active-turn run attribution (no session-history guessing, no manual run_id in tests) isolates late callbacks/reports from legitimate new runs across same-member reuse, same-ticket rework, and served-remote members', async () => {
    const m = await makeTeam({ local: ['session-r', 'session-m1'] })
    const tools = new Map<string, { execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<Record<string, unknown>> }>()
    registerSuperagentTools({ tools: { register: (t: { name: string; execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<Record<string, unknown>> }) => { tools.set(t.name, t) } } } as never, () => m.h)
    const ticketReport = tools.get('a2a_ticket_report')!
    expect(ticketReport).toBeDefined()

    const t1 = m.accept('tool-t1')
    const b1 = await m.waitBound('session-m1', t1)
    const run1 = runOf(b1)
    const del1 = m.delivered.find(d => d.member === 'session-m1' && d.ticketId === t1 && d.run === run1)!
    expect(del1.messageId).toBeTruthy()
    expect(del1.text).toContain(`run: ${run1}`)

    // Session claims host-issued messageId for run1 in runtime turn 1 -> host binds (session-m1, turn 1) = run1.
    const agent = { id: 'session-m1', session: { events: [{ type: 'turn/start', data: { turn: 1 } }], snapshotEvents: () => [] } }
    m.h.memberInboxClaimed('session-m1', del1.messageId, 1)
    expect(m.h.activeTurnRunOf('session-m1', t1, 1)).toBe(run1)

    // Formal a2a_ticket_report WITHOUT passing run_id binds run1 via host's runtime turn 1 binding!
    expect(await ticketReport.execute({
      ticket_id: t1,
      state: 'ready',
      summary: 'formal tool ready',
      pull_request: PR_URL,
      delivery_evidence: { head: HEAD_SHA, base: COMPLETE_EVIDENCE.base, tree: TREE_SHA, verdict: 'PASS' },
    }, { agent, turn: 1 })).toMatchObject({ ok: true, ticketId: t1 })
    seedHostReview(m.h, { ticketId: t1, verdict: { pass: true, checked: 'verified' } })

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

    // Same-member reuse: t2 launches on session-m1 with run2.
    const b2 = await m.waitBound('session-m1', t2)
    const run2 = runOf(b2)
    expect(run2).not.toBe(run1)
    const del2 = m.delivered.find(d => d.member === 'session-m1' && d.ticketId === t2 && d.run === run2)!
    expect(del2.messageId).toBeTruthy()

    // Case A (post-claim race!): Turn 2 ALREADY claims del2.messageId FIRST (binding (session-m1, turn 2) = run2),
    // and THEN late Turn 1 callbacks (report, idle, error) AND unattributed lifecycle events arrive!
    // NONE of them may touch, consume, or fail Turn 2's active run2 binding!
    agent.session.events = [{ type: 'turn/start', data: { turn: 2 } }]
    m.h.memberInboxClaimed('session-m1', del2.messageId, 2)
    expect(m.h.activeTurnRunOf('session-m1', t2, 2)).toBe(run2)
    expect(m.h.activeTurnRunOf('session-m1', t1, 1)).toBe(run1)

    // Late Turn 1 report (even forging args.run_id=run2!) reconciles-only and leaves t2/run2 untouched.
    expect(await ticketReport.execute({ ticket_id: t1, state: 'failed', summary: 'late turn 1 report after turn 2 claim' }, { agent, turn: 1 })).toMatchObject({ ok: true, stale: true, reconciled: true })
    expect(await ticketReport.execute({ ticket_id: t2, state: 'failed', summary: 'forged run2 inside turn 1', run_id: run2 }, { agent, turn: 1 })).toMatchObject({ ok: true, stale: true, reconciled: true })
    // Late Turn 1 idle & error arriving AFTER Turn 2 claimed MUST consume only turn 1 (stale) and NEVER consume or fail Turn 2!
    m.h.memberIdle('session-m1', undefined, 1)
    m.h.memberFailed('session-m1', new Error('late turn 1 error after turn 2 claim'), undefined, 1)
    // Unattributed idle & error (missing turn identity while numbered turn 2 is active) MUST reconcile-only and NEVER consume Turn 2!
    m.h.memberIdle('session-m1')
    m.h.memberFailed('session-m1', new Error('unattributed stray error'))
    expect(m.h.activeTurnRunOf('session-m1', t2, 2)).toBe(run2)
    expect(m.h.executor.bindingOf('session-m1')?.ticketId).toBe(t2)
    expect(runOf(m.h.executor.bindingOf('session-m1')!)).toBe(run2)
    expect(m.h.store.tickets.get(t2)?.assignments[0]?.report).toBeUndefined()

    // Case B: Non-superagent turn 3 claiming an unrecognized message leaves turn 3 unbound (reconciles-only) without losing turn 2 isolation!
    m.h.memberInboxClaimed('session-m1', 'unrecognized-person-msg', 3)
    expect(m.h.activeTurnRunOf('session-m1', t2, 3)).toBeUndefined()
    expect(await ticketReport.execute({ ticket_id: t2, state: 'failed', summary: 'non-superagent turn 3 report' }, { agent, turn: 3 })).toMatchObject({ ok: true, stale: true, reconciled: true })
    m.h.memberTurnStopping('session-m1', 3)
    m.h.memberIdle('session-m1') // consumes stopping turn 3 (unattributed) -> MUST NOT touch t2/run2!
    // #1565 follow-up: turn 3 began, so turn 2 ended: t2 settled on run2 as a turn end without a report does (parked,
    // off the member's slot), and turn 3's own stopping idle left it there.
    expect(m.h.executor.bindingOf('session-m1')).toBeUndefined()
    expect(m.h.executor.slotStateOf('session-m1').parkedTickets).toContainEqual(expect.objectContaining({ ticketId: t2, run: run2 }))

    // Case C: Legitimate Turn 2 report WITHOUT manual run_id succeeds cleanly on t2/run2, and Turn 2's own stopping+idle settles it!
    expect(await ticketReport.execute({ ticket_id: t2, state: 'progress', summary: 't2 run2 progress via host turn 2 binding' }, { agent, turn: 2 })).toMatchObject({ ok: true, ticketId: t2 })
    expect(m.h.store.tickets.get(t2)?.assignments[0]?.report?.summary).toBe('t2 run2 progress via host turn 2 binding')

    // Finish t2; status reads do NOT wake parked t1.
    m.h.engine.stopTicket(t2, 'done')
    await vi.waitFor(() => { expect(m.h.executor.bindingOf('session-m1')).toBeUndefined() })
    expect((m.h.state() as { executor: { slots: Array<{ member: string; executionSlotsUsed: number }> } }).executor.slots.find(s => s.member === 'session-m1')?.executionSlotsUsed).toBe(0)
    expect(m.h.executor.bindingOf('session-m1')).toBeUndefined()

    // Same-ticket rework: genuine rework wakes t1 on brand-new run3!
    m.h.engine.note(t1, 'PR review requested rework')
    const b3 = await m.waitBound('session-m1', t1)
    const run3 = runOf(b3)
    expect(run3).not.toBe(run1)
    expect(run3).not.toBe(run2)
    const del3 = m.delivered.find(d => d.member === 'session-m1' && d.ticketId === t1 && d.run === run3)!
    expect(del3.messageId).toBeTruthy()

    // Before del3 is claimed into turn 4, unattributed report still reconciles-only (no manual run_id passed).
    expect(await ticketReport.execute({ ticket_id: t1, state: 'failed', summary: 'pre-claim rework report' }, { agent, turn: 4 })).toMatchObject({ ok: true, stale: true, reconciled: true })
    // Claim del3.messageId into turn 4 -> host binds (session-m1, turn 4) = run3 -> report WITHOUT manual run_id succeeds on t1/run3!
    agent.session.events = [{ type: 'turn/start', data: { turn: 4 } }]
    m.h.memberInboxClaimed('session-m1', del3.messageId, 4)
    expect(m.h.activeTurnRunOf('session-m1', t1, 4)).toBe(run3)
    expect(await ticketReport.execute({ ticket_id: t1, state: 'progress', summary: 't1 run3 rework via host turn 4 binding' }, { agent, turn: 4 })).toMatchObject({ ok: true, ticketId: t1 })
    expect(m.h.store.tickets.get(t1)?.assignments[0]?.report?.summary).toBe('t1 run3 rework via host turn 4 binding')

    // Served remote member host: binds messageId -> run ONLY on inbox claim, NEVER backfills from last received assignment!
    const signedPosts: Array<{ path: string; body: Record<string, unknown> }> = []
    let remMsgSeq = 0
    const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
    const servedHome = mkdtempSync(join(tmpdir(), 'sa-t08-served-'))
    const served = new SuperagentHost({
      canvasTeam: () => undefined,
      home: servedHome,
      logger: { info: () => {}, warn: () => {} },
      deliverToSession: () => ({ ok: true, messageId: `rem-msg-${String(++remMsgSeq)}` }),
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
    expect(served.assignedWork('assign', 'dsh/m-remote', 'team-key', '[superagent assignment] ticket t-rem «Remote»', 'remote-run-9', 't-rem')).toEqual({ ok: true })
    // Before inbox claim: un-attributed idle/error MUST NOT be backfilled with 'remote-run-9'!
    served.memberIdle('session-remote')
    served.memberFailed('session-remote', new Error('unattributed remote err'))
    expect(signedPosts).toHaveLength(2)
    for (const post of signedPosts) {
      expect((post.body.report as Record<string, unknown>).run_id).toBeUndefined()
    }
    // After host-issued inbox claim (`rem-msg-1`), activeTurnRun is bound to 'remote-run-9' and memberIdle sends run_id WITHOUT manual arg!
    signedPosts.length = 0
    served.memberInboxClaimed('session-remote', 'rem-msg-1')
    expect(served.activeTurnRunOf('session-remote', 't-rem')).toBe('remote-run-9')
    served.memberIdle('session-remote')
    // Second stray idle after turn ended has activeTurnRun cleared -> sends NO run_id!
    served.memberIdle('session-remote')
    expect(signedPosts).toEqual([
      expect.objectContaining({ path: '/a2a/superagent-team', body: expect.objectContaining({ op: 'read', report: expect.objectContaining({ run_id: 'remote-run-9' }) }) }),
      expect.objectContaining({ path: '/a2a/superagent-team', body: expect.objectContaining({ op: 'idle', report: expect.objectContaining({ run_id: 'remote-run-9' }) }) }),
      expect.objectContaining({ path: '/a2a/superagent-team', body: expect.objectContaining({ op: 'idle', report: expect.not.objectContaining({ run_id: expect.anything() }) }) }),
    ])
    await served.stop()
    await m.h.stop()
  })

  it('Acceptance 4: rolls back pre-commit delivery-release save failure and recovers idempotently across restart without double-releasing', async () => {
    const m = await makeTeam({ local: ['session-r', 'session-m1'] })
    const t1 = m.accept('ticket-restart')
    const b1 = await m.waitBound('session-m1', t1)
    const run1 = runOf(b1)
    expect(recordReportCoordinates(m.h, 'session-m1', t1, 'PASS', run1)).toMatchObject({ ok: true })
    seedHostReview(m.h, { ticketId: t1, verdict: { pass: true, checked: 'verified' } })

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
    const stPending = m.h.state() as { executor: { reconcileBlocked: boolean; pendingSupersedes: Array<{ status: string }>; queued: Array<{ ticketId: string; reason: string }> } }
    expect(stPending.executor.reconcileBlocked).toBe(true)
    expect(stPending.executor.pendingSupersedes).toHaveLength(1)
    expect(stPending.executor.queued.every(q => q.reason === 'reconcile-blocked')).toBe(true)
    m.h.executor.launch()
    await new Promise(r => setTimeout(r, 30))
    expect(m.h.executor.bindingOf('session-m1')).toBeUndefined()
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
    const newTicket = mBootFail.h.store.tickets.get(newId)!
    mBootFail.h.executor.start(newTicket, newTicket.assignments.at(-1)!)
    const bNew = await mBootFail.waitBound('session-m1', newId)
    expect(runOf(bNew)).not.toBe(oldRun)
    const endedOld = mBootFail.h.store.tickets.get(oldId)!
    expect(endedOld.ended?.outcome).toBe('stopped')
    expect(endedOld.assignments[0]?.report?.summary).toBe('initial review notes')
    expect(endedOld.inputs.filter(i => i.id === 'supersede-notice:op-sup-authoritative')).toHaveLength(1)
    expect(mBootFail.h.reconcilePendingSupersedes()).toEqual({ reconciled: 0, pending: 0 })
    await mBootFail.h.stop()
  })

  it('HTTP /__dsh_a2a/superagent gates release-slot and supersede behind browserOwnerProof (refuses bare key and scoped delegate, allows full delegate and browser owner)', async () => {
    const m = await makeTeam({ local: ['session-r', 'session-m1'] })
    const t1 = m.accept('http-t1')
    const b1 = await m.waitBound('session-m1', t1)
    const run1 = runOf(b1)
    expect(recordReportCoordinates(m.h, 'session-m1', t1, 'PASS', run1)).toMatchObject({ ok: true })
    seedHostReview(m.h, { ticketId: t1, verdict: { pass: true, checked: 'verified' } })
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

  it('Rule B reconcile barrier + durable deferred dispatch: confirmed once, explicit refused (not-sent) never dropped across restart, thrown/crashed send held as unknown and NEVER auto-replayed', async () => {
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

      const tA = mA.accept('in-flight-A', { member: 'session-m1' })
      const tB = mA.accept('queued-B', { member: 'session-m2' })
      const tNew = mA.accept('replacement-for-old', { member: 'session-m3' })
      await vi.waitFor(() => { expect(releaseA).toBeDefined() })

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

      releaseA!(true)
      await mA.waitBound('session-m1', tA)
      await new Promise(resolve => setTimeout(resolve, 40))
      expect(mA.h.executor.bindingOf('session-m2')).toBeUndefined()
      expect(mA.delivered.filter(d => d.text.includes('«queued-B»'))).toHaveLength(0)

      expect(mA.h.reconcilePendingSupersedes()).toEqual({ reconciled: 1, pending: 0 })
      await mA.waitBound('session-m2', tB)
      await mA.waitBound('session-m3', tNew)
      mA.h.executor.launch()
      await new Promise(resolve => setTimeout(resolve, 40))
      expect(mA.delivered.filter(d => d.text.includes('«queued-B»'))).toHaveLength(1)
    } finally {
      await mA.h.stop()
    }

    // Part B: deferred prepared assignment transitions cleanly: `not-sent` while blocked -> `refused` stays `not-sent` (never dropped, survives restart!) -> `confirmed` once delivered!
    let finishPrepareB: ((res: { ok: boolean; output: string }) => void) | undefined
    let allowDeliverB = false
    const wsB = mkdtempSync(join(tmpdir(), 'sa-t08-prep-b-'))
    const mB = await makeTeam({
      local: ['session-r', 'session-m1', 'session-m2'],
      workspaceOf: () => wsB,
      prepare: { command: 'true', timeoutMs: 60_000 },
      runPrepare: (_cmd, _cwd, env) => {
        if (env.SUPERAGENT_MEMBER === 'session-m1') return new Promise(resolve => { finishPrepareB = resolve })
        return Promise.resolve({ ok: true, output: 'ok' })
      },
      deliver: (_member, text) => text.includes('«prep-refuse-then-confirm»') ? allowDeliverB : true,
    })
    let tPrepB = ''
    try {
      const tOld = mB.accept('prep-old-b', { member: 'session-m2' })
      const bOld = await mB.waitBound('session-m2', tOld)
      const oldRun = runOf(bOld)
      const tNew = mB.accept('prep-new-b', { member: 'session-m2' })

      tPrepB = mB.accept('prep-refuse-then-confirm', { member: 'session-m1' })
      await vi.waitFor(() => { expect(finishPrepareB).toBeDefined() })

      const atomicSpy = vi.spyOn(mB.h.store, 'atomic').mockImplementationOnce(() => { throw new Error('store down') })
      expect(mB.h.supersedeTicket({
        operationId: 'op-prep-b',
        oldTicketId: tOld,
        oldRun,
        newTicketId: tNew,
        sharedRef: 'org/repo#90',
        reason: 'barrier before prepare finish',
        actor: 'browser-owner',
      })).toMatchObject({ ok: true, status: 'committed-pending-reconcile' })
      atomicSpy.mockRestore()

      finishPrepareB!({ ok: true, output: 'ok' })
      await vi.waitFor(() => {
        expect(mB.h.executor.slotStateOf('session-m1').activeBindings[0]?.cardDelivery).toBe('not-sent')
      })
      expect(mB.delivered.filter(d => d.text.includes('«prep-refuse-then-confirm»'))).toHaveLength(0)

      // Unblock barrier while delivery adapter explicitly returns `false` (confirmed NOT sent!) ->
      // ticket MUST NOT be dropped; binding stays durably `not-sent` (`deferredAssign: true`) with delivery error recorded!
      expect(mB.h.reconcilePendingSupersedes()).toEqual({ reconciled: 1, pending: 0 })
      await vi.waitFor(() => {
        expect(mB.delivered.filter(d => d.text.includes('«prep-refuse-then-confirm»'))).toHaveLength(1)
      })
      await new Promise(resolve => setTimeout(resolve, 40))
      expect(mB.h.executor.bindingOf('session-m1')?.ticketId).toBe(tPrepB)
      expect(mB.h.executor.slotStateOf('session-m1').activeBindings[0]?.cardDelivery).toBe('not-sent')
      expect(mB.h.store.tickets.get(tPrepB)?.delivery?.error).toContain('did not receive')
      await mB.h.stop()

      // Restart host after confirmed not-sent -> recover() preserves `not-sent` and delivers ONCE now that adapter succeeds!
      const mB2 = await makeTeam({
        home: mB.home,
        local: ['session-r', 'session-m1', 'session-m2'],
        workspaceOf: () => wsB,
        prepare: { command: 'true', timeoutMs: 60_000 },
        deliver: () => true,
      })
      try {
        await mB2.waitBound('session-m1', tPrepB)
        expect(mB2.h.executor.slotStateOf('session-m1').activeBindings[0]?.cardDelivery).toBe('confirmed')
        expect(mB2.delivered.filter(d => d.text.includes('«prep-refuse-then-confirm»'))).toHaveLength(1)
      } finally {
        await mB2.h.stop()
      }
    } finally {
      await mB.h.stop()
    }

    // Part C: deferred delivery throws (unknown acceptance) -> durably held as `unknown`, NEVER auto-replayed across launch/tick/restart!
    let finishPrepareC: ((res: { ok: boolean; output: string }) => void) | undefined
    const wsC = mkdtempSync(join(tmpdir(), 'sa-t08-prep-c-'))
    const mC = await makeTeam({
      local: ['session-r', 'session-m1', 'session-m2'],
      workspaceOf: () => wsC,
      prepare: { command: 'true', timeoutMs: 60_000 },
      runPrepare: (_cmd, _cwd, env) => {
        if (env.SUPERAGENT_MEMBER === 'session-m1') return new Promise(resolve => { finishPrepareC = resolve })
        return Promise.resolve({ ok: true, output: 'ok' })
      },
      deliver: (_member, text) => {
        if (text.includes('«prep-unknown-throw»')) throw new Error('transport dropped after unknown insertion')
        return true
      },
    })
    let tPrepC = ''
    try {
      const tOld = mC.accept('prep-old-c', { member: 'session-m2' })
      const bOld = await mC.waitBound('session-m2', tOld)
      const oldRun = runOf(bOld)
      const tNew = mC.accept('prep-new-c', { member: 'session-m2' })

      tPrepC = mC.accept('prep-unknown-throw', { member: 'session-m1' })
      await vi.waitFor(() => { expect(finishPrepareC).toBeDefined() })

      const atomicSpy = vi.spyOn(mC.h.store, 'atomic').mockImplementationOnce(() => { throw new Error('store down') })
      expect(mC.h.supersedeTicket({
        operationId: 'op-prep-c',
        oldTicketId: tOld,
        oldRun,
        newTicketId: tNew,
        sharedRef: 'org/repo#91',
        reason: 'barrier before unknown throw',
        actor: 'browser-owner',
      })).toMatchObject({ ok: true, status: 'committed-pending-reconcile' })
      atomicSpy.mockRestore()

      finishPrepareC!({ ok: true, output: 'ok' })
      await vi.waitFor(() => {
        expect(mC.h.executor.slotStateOf('session-m1').activeBindings[0]?.cardDelivery).toBe('not-sent')
      })

      expect(mC.h.reconcilePendingSupersedes()).toEqual({ reconciled: 1, pending: 0 })
      await vi.waitFor(() => {
        expect(mC.h.executor.slotStateOf('session-m1').activeBindings[0]?.cardDelivery).toBe('unknown')
      })
      expect(mC.delivered.filter(d => d.member === 'session-m1' && d.text.includes('«prep-unknown-throw»'))).toHaveLength(1)
      expect(mC.h.store.tickets.get(tPrepC)?.assignments[0]?.report?.summary).toContain('unknown')

      // Launch / restart MUST NOT auto-replay an `unknown` deferred delivery!
      mC.h.executor.launch()
      await new Promise(resolve => setTimeout(resolve, 40))
      expect(mC.delivered.filter(d => d.member === 'session-m1' && d.text.includes('«prep-unknown-throw»'))).toHaveLength(1)
      await mC.h.stop()

      const mC2 = await makeTeam({
        home: mC.home,
        local: ['session-r', 'session-m1', 'session-m2'],
        workspaceOf: () => wsC,
        prepare: { command: 'true', timeoutMs: 60_000 },
        deliver: () => true,
      })
      try {
        await new Promise(resolve => setTimeout(resolve, 40))
        expect(mC2.h.executor.slotStateOf('session-m1').activeBindings[0]?.cardDelivery).toBe('unknown')
        expect(mC2.delivered.filter(d => d.member === 'session-m1' && d.text.includes('«prep-unknown-throw»'))).toHaveLength(0)
      } finally {
        await mC2.h.stop()
      }
    } finally {
      await mC.h.stop()
    }

    // Part D: process interrupted/crashed mid-deferred-send (`card === 'sending'` on disk) ->
    // restart `recover()` transitions it to `unknown` and NEVER auto-replays!
    let finishPrepareD: ((res: { ok: boolean; output: string }) => void) | undefined
    let hangSendD = false
    const wsD = mkdtempSync(join(tmpdir(), 'sa-t08-prep-d-'))
    const mD = await makeTeam({
      local: ['session-r', 'session-m1', 'session-m2'],
      workspaceOf: () => wsD,
      prepare: { command: 'true', timeoutMs: 60_000 },
      runPrepare: (_cmd, _cwd, env) => {
        if (env.SUPERAGENT_MEMBER === 'session-m1') return new Promise(resolve => { finishPrepareD = resolve })
        return Promise.resolve({ ok: true, output: 'ok' })
      },
      deliver: (_member, text) => {
        if (text.includes('«prep-crash-mid-send»')) {
          hangSendD = true
          return new Promise<boolean>(() => { /* hangs until process stops/crashes */ })
        }
        return true
      },
    })
    try {
      const tOld = mD.accept('prep-old-d', { member: 'session-m2' })
      const bOld = await mD.waitBound('session-m2', tOld)
      const oldRun = runOf(bOld)
      const tNew = mD.accept('prep-new-d', { member: 'session-m2' })

      mD.accept('prep-crash-mid-send', { member: 'session-m1' })
      await vi.waitFor(() => { expect(finishPrepareD).toBeDefined() })

      const atomicSpy = vi.spyOn(mD.h.store, 'atomic').mockImplementationOnce(() => { throw new Error('store down') })
      expect(mD.h.supersedeTicket({
        operationId: 'op-prep-d',
        oldTicketId: tOld,
        oldRun,
        newTicketId: tNew,
        sharedRef: 'org/repo#92',
        reason: 'barrier before mid-send crash',
        actor: 'browser-owner',
      })).toMatchObject({ ok: true, status: 'committed-pending-reconcile' })
      atomicSpy.mockRestore()

      finishPrepareD!({ ok: true, output: 'ok' })
      await vi.waitFor(() => {
        expect(mD.h.executor.slotStateOf('session-m1').activeBindings[0]?.cardDelivery).toBe('not-sent')
      })

      expect(mD.h.reconcilePendingSupersedes()).toEqual({ reconciled: 1, pending: 0 })
      await vi.waitFor(() => {
        expect(hangSendD).toBe(true)
        expect(mD.h.executor.slotStateOf('session-m1').activeBindings[0]?.cardDelivery).toBe('sending')
      })
      // Simulate process crash while `card: 'sending'` is persisted on disk!
      await mD.h.stop()

      const mD2 = await makeTeam({
        home: mD.home,
        local: ['session-r', 'session-m1', 'session-m2'],
        workspaceOf: () => wsD,
        prepare: { command: 'true', timeoutMs: 60_000 },
        deliver: () => true,
      })
      try {
        await new Promise(resolve => setTimeout(resolve, 40))
        expect(mD2.h.executor.slotStateOf('session-m1').activeBindings[0]?.cardDelivery).toBe('unknown')
        expect(mD2.delivered.filter(d => d.member === 'session-m1' && d.text.includes('«prep-crash-mid-send»'))).toHaveLength(0)
      } finally {
        await mD2.h.stop()
      }
    } finally {
      await mD.h.stop()
    }

    // Part E: direct preparation-complete path (NO pending reconcile barrier!) persists `deferredAssign: true` BEFORE
    // entering `deliverPreparedAssignment()`, so a crash right between preparation save and delivery is unmistakably
    // recognized by `recover()` as `not-sent` (never interrupted, never unknown) and delivered cleanly ONCE on restart!
    let finishPrepareE: ((res: { ok: boolean; output: string }) => void) | undefined
    const wsE = mkdtempSync(join(tmpdir(), 'sa-t08-prep-e-'))
    const mE = await makeTeam({
      local: ['session-r', 'session-m1'],
      workspaceOf: () => wsE,
      prepare: { command: 'true', timeoutMs: 60_000 },
      runPrepare: () => new Promise(resolve => { finishPrepareE = resolve }),
      deliver: () => true,
    })
    try {
      const tPrepE = mE.accept('prep-direct-crash-before-send', { member: 'session-m1' })
      await vi.waitFor(() => { expect(finishPrepareE).toBeDefined() })
      // Intercept right as `deliverPreparedAssignment` is entered (after `prepareThenAssign`'s `this.save()`!) to simulate crash before sending.
      let sawNotSentOnDisk = false
      const deliverSpy = vi.spyOn(mE.h.executor as unknown as { deliverPreparedAssignment: () => Promise<string> }, 'deliverPreparedAssignment').mockImplementationOnce(async () => {
        const persisted = JSON.parse(readFileSync(join(mE.home, 'superagent', 'executor.json'), 'utf8')) as { bindings?: Array<{ ticketId: string; deferredAssign?: boolean; card?: string }> }
        const row = persisted.bindings?.find(b => b.ticketId === tPrepE)
        sawNotSentOnDisk = row?.deferredAssign === true && row?.card === undefined
        return 'refused'
      })
      finishPrepareE!({ ok: true, output: 'ok' })
      await vi.waitFor(() => { expect(deliverSpy).toHaveBeenCalledTimes(1) })
      deliverSpy.mockRestore()
      expect(sawNotSentOnDisk).toBe(true)
      expect(mE.h.executor.slotStateOf('session-m1').activeBindings[0]?.cardDelivery).toBe('not-sent')
      expect(mE.delivered.filter(d => d.member === 'session-m1' && d.text.includes('«prep-direct-crash-before-send»'))).toHaveLength(0)
      await mE.h.stop()

      // Restart on same home -> recover() recognizes `not-sent` (not interrupted / not unknown) and delivers ONCE!
      const mE2 = await makeTeam({
        home: mE.home,
        local: ['session-r', 'session-m1'],
        workspaceOf: () => wsE,
        prepare: { command: 'true', timeoutMs: 60_000 },
        deliver: () => true,
      })
      try {
        await mE2.waitBound('session-m1', tPrepE)
        expect(mE2.h.executor.slotStateOf('session-m1').activeBindings[0]?.cardDelivery).toBe('confirmed')
        expect(mE2.delivered.filter(d => d.member === 'session-m1' && d.text.includes('«prep-direct-crash-before-send»'))).toHaveLength(1)
      } finally {
        await mE2.h.stop()
      }
    } finally {
      await mE.h.stop()
    }
  }, 20_000)

  it('Merge invariant (#1068 x #1070): unattributed report never falls back to soleParkedOf after T08 release, and restart reconciles supersedes before orphaned running assignments', async () => {
    // Part 1: After T08 delivery slot release leaves t1 as the sole parked ticket (no active binding),
    // omitting both ticketId and run must reconcile-only instead of falling back to soleParkedOf().
    const m = await makeTeam({ local: ['session-r', 'session-m1'] })
    try {
      const t1 = m.accept('sole-parked-after-t08')
      const b1 = await m.waitBound('session-m1', t1)
      const run1 = runOf(b1)
      expect(recordReportCoordinates(m.h, 'session-m1', t1, 'PASS', run1)).toMatchObject({ ok: true })
      seedHostReview(m.h, { ticketId: t1, verdict: { pass: true, checked: 'verified' } })
      expect(m.h.releaseDeliveredSlot({
        operationId: 'op-merge-parked-guard',
        ticketId: t1,
        assignmentId: b1.assignmentId,
        run: run1,
        reason: 'formal delivery verified; sole parked ticket',
        actor: 'browser-owner',
        evidence: COMPLETE_EVIDENCE,
      })).toMatchObject({ ok: true, released: true })

      // Sanity: no active binding, t1 is the sole parked binding, and attribution is required.
      expect(m.h.executor.bindingOf('session-m1')).toBeUndefined()
      expect(m.h.executor.soleParkedOf('session-m1')?.ticketId).toBe(t1)
      expect(m.h.executor.requiresRunAttribution('session-m1')).toBe(true)

      const beforeSummary = m.h.store.tickets.get(t1)!.assignments.at(-1)!.report?.summary
      const unattributed = m.h.report('session-m1', { state: 'failed', summary: 'unattributed late failure' })
      expect(unattributed).toMatchObject({ ok: true, stale: true, reconciled: true })
      expect(m.h.store.tickets.get(t1)!.assignments.at(-1)!.report?.summary).toBe(beforeSummary)
    } finally {
      await m.h.stop()
    }

    // Part 2: On restart with BOTH a committed pending supersede (tOld -> tNew on m1) AND an orphaned running assignment
    // (tOrphan on m2), start() reconciles supersedes first (closing tOld cleanly, never rebinding tOld as an orphan)
    // and then reconciles tOrphan before launching pending assignments.
    const m2 = await makeTeam({ local: ['session-r', 'session-m1', 'session-m2'] })
    try {
      const tOld = m2.accept('superseded-before-restart', { member: 'session-m1' })
      const bOld = await m2.waitBound('session-m1', tOld)
      const tNew = m2.accept('replacement-for-tOld', { member: 'session-m1' })
      const tOrphan = m2.accept('orphaned-running-on-m2', { member: 'session-m2' })
      await m2.waitBound('session-m2', tOrphan)
      m2.h.memberIdle('session-m2')
      await vi.waitFor(() => { expect(m2.h.executor.bindingOf('session-m2')).toBeUndefined() })

      // Simulate crash right after supersede commit (before alignment stops tOld) + lost parked binding for tOrphan.
      const stopSpy = vi.spyOn(m2.h.engine, 'stopTicket').mockImplementationOnce(() => { throw new Error('simulated crash before alignment') })
      const sup = m2.h.supersedeTicket({
        operationId: 'op-merge-restart-order',
        oldTicketId: tOld,
        oldRun: runOf(bOld),
        newTicketId: tNew,
        sharedRef: 'org/repo#965',
        reason: 'owner replaces stalled tOld',
        actor: 'browser-owner',
        member: 'session-m1',
      })
      stopSpy.mockRestore()
      expect(sup).toMatchObject({ ok: true, status: 'committed-pending-reconcile' })
      await m2.h.stop()

      // Drop m2's parked binding for tOrphan from executor.json so tOrphan becomes an orphaned running assignment.
      const execPath = join(m2.home, 'superagent', 'executor.json')
      const raw = JSON.parse(readFileSync(execPath, 'utf8')) as { parked?: Array<{ ticketId: string }> }
      raw.parked = (raw.parked ?? []).filter(b => b.ticketId !== tOrphan)
      writeFileSync(execPath, JSON.stringify(raw))

      // Restart: supersede reconciles first (tOld ended, tNew starts on m1) AND tOrphan rebinds to m2!
      const m2Restart = await makeTeam({ home: m2.home, local: ['session-r', 'session-m1', 'session-m2'] })
      try {
        expect(m2Restart.h.executor.hasPendingReconcile()).toBe(false)
        expect(m2Restart.h.store.tickets.get(tOld)!.ended).toBeDefined()
        expect(m2Restart.h.executor.bindingFor('session-m2', tOrphan)).toBeDefined()
        await m2Restart.waitBound('session-m1', tNew)
        expect(m2Restart.h.report('session-m2', { state: 'progress', summary: 'orphan still alive after supersede recovery' }, tOrphan)).toMatchObject({ ok: true, ticketId: tOrphan })
      } finally {
        await m2Restart.h.stop()
      }
    } finally {
      await m2.h.stop()
    }
  })
})
