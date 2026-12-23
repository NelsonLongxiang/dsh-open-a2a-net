// @vitest-environment node
/**
 * #125 P2a regression tests:
 * - `TaskRecord.delegations` validation, persistence, archive preservation, and fail-closed restore;
 * - `judgeSettlement` `'delegated-member'` chain role & `#139` single-active-holder boundary;
 * - `TaskLedger.delegateTask` / `rollbackDelegation` / `prepareReceipt` / `markAnswered` / `evictInbound`;
 * - Hop cap (`HANDOFF_MAX_HOPS = 4`), entry cap (`TASK_DELEGATIONS_CAP = 4`), acyclicity, and explicit error codes.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync } from '../temp-dirs.ts'
import {
  HANDOFF_MAX_HOPS,
  TASK_DELEGATIONS_CAP,
  activeDelegationHolder,
  parseDelegations,
  validateWireHandoff,
  type TaskDelegation,
} from '../../src/task-delegation.ts'
import { judgeSettlement, type Settler, type SettlementFacts, type SettlementRow } from '../../src/task-auth.ts'
import { TaskLedger } from '../../src/task-ledger.ts'
import { receiptBirth, receiptPayloadHash, receiptTransportId, type ReceiptOutboxRecord } from '../../src/receipt-outbox.ts'

const CANVAS = 'dsh/canvas/ops'
const A = 'dsh/aaaa1111'
const B = 'dsh/bbbb2222'
const C = 'dsh/cccc3333'
const D = 'dsh/dddd4444'
const E = 'dsh/eeee5555'
const F = 'dsh/ffff6666'
const CALLER = 'dsh/99990000'

function tmpLedgerPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-a2a-delegation-'))
  return join(dir, 'tasks.json')
}

function localSettler(caller: string): Settler {
  return { caller, proof: 'in-process', ingress: 'local' }
}

function facts(overrides: Partial<SettlementFacts> = {}): SettlementFacts {
  return {
    hostLabel: 'host-node',
    membersOf: (team: string) => (team === CANVAS ? [A, B, C, D, E, F] : undefined),
    ...overrides,
  }
}

function enforceJudge(caller: string, extraFacts: Partial<SettlementFacts> = {}) {
  const settler = localSettler(caller)
  return {
    enforce: true,
    settler: { caller: settler.caller, proof: settler.proof, ingress: settler.ingress },
    check: (row: SettlementRow, echo: boolean) => judgeSettlement(row, settler, facts({ ...extraFacts, echo })),
  }
}

describe('#125 P2a: TaskRecord.delegations and judgeSettlement delegated-member', () => {
  it('preserves #139 baseline: un-delegated canvas peer is still refused as settler-off-chain', () => {
    const row: SettlementRow = { team: CANVAS, peer: 'local', deliveredTo: A }
    expect(judgeSettlement(row, localSettler(A), facts())).toEqual({ ok: true, role: 'target-member' })
    expect(judgeSettlement(row, localSettler(B), facts())).toEqual({ ok: false, reason: 'settler-off-chain' })
  })

  it('authorizes ONLY the delegation chain tail as delegated-member and revokes former holders', () => {
    const d1: TaskDelegation = { from: A, to: B, canvas: CANVAS, at: 1000, proof: 'in-process', by: 'holder' }
    const d2: TaskDelegation = { from: B, to: C, canvas: CANVAS, at: 2000, proof: 'in-process', by: 'holder' }
    const row: SettlementRow = { team: CANVAS, peer: 'local', deliveredTo: A, delegations: [d1, d2] }

    expect(judgeSettlement(row, localSettler(C), facts())).toEqual({ ok: true, role: 'delegated-member' })
    expect(judgeSettlement(row, localSettler(A), facts())).toEqual({ ok: false, reason: 'settler-off-chain' })
    expect(judgeSettlement(row, localSettler(B), facts())).toEqual({ ok: false, reason: 'settler-off-chain' })
    expect(judgeSettlement(row, localSettler(D), facts())).toEqual({ ok: false, reason: 'settler-off-chain' })
  })

  it('enforces onBehalfOf host-face match against the active delegated tail only', () => {
    const d1: TaskDelegation = { from: A, to: B, canvas: CANVAS, at: 1000, proof: 'in-process', by: 'holder' }
    const row: SettlementRow = { team: CANVAS, peer: 'local', deliveredTo: A, delegations: [d1] }
    const hostSettler = localSettler('host-node')

    expect(judgeSettlement(row, hostSettler, facts({ onBehalfOf: B }))).toEqual({ ok: true, role: 'host-face' })
    expect(judgeSettlement(row, hostSettler, facts({ onBehalfOf: A }))).toEqual({ ok: false, reason: 'on-behalf-mismatch' })
  })

  it('never allows weak content echoes to settle via delegated-member', () => {
    const d1: TaskDelegation = { from: A, to: B, canvas: CANVAS, at: 1000, proof: 'in-process', by: 'holder' }
    const row: SettlementRow = { team: CANVAS, peer: 'local', deliveredTo: A, delegations: [d1] }

    expect(judgeSettlement(row, localSettler(B), facts({ echo: true }))).toEqual({ ok: false, reason: 'echo-off-chain' })
  })

  it('rejects corrupt, cyclic, mismatched, or over-cap delegations fail-closed', () => {
    const warnings: string[] = []
    const warn = (m: string) => { warnings.push(m) }
    const validHop = (from: string, to: string, at: number): TaskDelegation => ({
      from, to, canvas: CANVAS, at, proof: 'in-process', by: 'holder',
    })

    // Non-array
    expect(parseDelegations('bad', A, CANVAS, warn)).toBeUndefined()
    // Broken chain (from !== deliveredTo)
    expect(parseDelegations([validHop(B, C, 1)], A, CANVAS, warn)).toBeUndefined()
    // Canvas mismatch
    expect(parseDelegations([{ ...validHop(A, B, 1), canvas: 'dsh/canvas/other' }], A, CANVAS, warn)).toBeUndefined()
    // Cycle back to deliveredTo
    expect(parseDelegations([validHop(A, B, 1), validHop(B, A, 2)], A, CANVAS, warn)).toBeUndefined()
    // Exceeds HANDOFF_MAX_HOPS / TASK_DELEGATIONS_CAP (5 entries > 4)
    expect(HANDOFF_MAX_HOPS).toBe(4)
    expect(TASK_DELEGATIONS_CAP).toBe(4)
    expect(parseDelegations([
      validHop(A, B, 1), validHop(B, C, 2), validHop(C, D, 3), validHop(D, E, 4), validHop(E, F, 5),
    ], A, CANVAS, warn)).toBeUndefined()
    // toPeerKey requires proof === 'origin-claim'
    expect(parseDelegations([{ ...validHop(A, B, 1), toPeerKey: 'key-1' }], A, CANVAS, warn)).toBeUndefined()
    // Over-cap field length
    expect(parseDelegations([{ ...validHop(A, 'x'.repeat(257), 1) }], A, CANVAS, warn)).toBeUndefined()
    expect(warnings.length).toBeGreaterThanOrEqual(7)

    // In judgeSettlement, a corrupt chain falls back strictly to deliveredTo (never widens authority to B).
    const corruptRow: SettlementRow = {
      team: CANVAS,
      peer: 'local',
      deliveredTo: A,
      delegations: [validHop(B, C, 1)],
    }
    expect(activeDelegationHolder(corruptRow)).toEqual({ holder: A, delegated: false })
    expect(judgeSettlement(corruptRow, localSettler(C), facts())).toEqual({ ok: false, reason: 'settler-off-chain' })
    expect(judgeSettlement(corruptRow, localSettler(A), facts())).toEqual({ ok: true, role: 'target-member' })
  })
})

describe('#125 P2a: TaskLedger.delegateTask, persistence, receipt auth, and caps', () => {
  it('supports multi-hop explicit handoff up to HANDOFF_MAX_HOPS (4), refuses 5th hop and cycles with explicit codes', () => {
    const file = tmpLedgerPath()
    let now = 10_000
    const ledger = new TaskLedger(file, { now: () => now })
    ledger.track('direct-h1', CANVAS, 'local', undefined, 'do work', { kind: 'session', id: CALLER }, {
      deliveredTo: A,
      receiverSessionId: 'session-aaaa111100000000',
    })

    const members = [A, B, C, D, E, F]

    // Unauthorized member cannot hand off
    expect(ledger.delegateTask('direct-h1', { from: B, to: C }, members)).toMatchObject({ ok: false, code: 'not-current-holder' })

    // Target outside canvas refused
    expect(ledger.delegateTask('direct-h1', { from: A, to: 'dsh/00009999' }, members)).toMatchObject({ ok: false, code: 'target-not-in-canvas' })

    // Self-handoff refused as cycle
    expect(ledger.delegateTask('direct-h1', { from: A, to: A }, members)).toMatchObject({ ok: false, code: 'handoff-cycle' })

    // Hop 1: A -> B
    now += 100
    const h1 = ledger.delegateTask('direct-h1', { from: A, fromSessionId: 'session-aaaa111100000000', to: B, toSessionId: 'session-bbbb222200000000' }, members)
    expect(h1.ok).toBe(true)
    if (h1.ok) {
      expect(h1.holder).toBe(B)
      expect(h1.delegations).toHaveLength(1)
    }

    // Former holder A can no longer hand off
    expect(ledger.delegateTask('direct-h1', { from: A, to: C }, members)).toMatchObject({ ok: false, code: 'not-current-holder' })

    // Cycle B -> A refused
    expect(ledger.delegateTask('direct-h1', { from: B, to: A }, members)).toMatchObject({ ok: false, code: 'handoff-cycle' })

    // Hops 2, 3, 4: B -> C -> D -> E
    now += 100
    expect(ledger.delegateTask('direct-h1', { from: B, to: C }, members).ok).toBe(true)
    now += 100
    expect(ledger.delegateTask('direct-h1', { from: C, to: D }, members).ok).toBe(true)
    now += 100
    const h4 = ledger.delegateTask('direct-h1', { from: D, to: E }, members)
    expect(h4.ok).toBe(true)
    if (h4.ok) expect(h4.delegations).toHaveLength(HANDOFF_MAX_HOPS)

    // Hop 5: E -> F refused with handoff-hop-limit without mutating ledger
    now += 100
    expect(ledger.delegateTask('direct-h1', { from: E, to: F }, members)).toMatchObject({ ok: false, code: 'handoff-hop-limit' })
    expect(ledger.find('direct-h1')?.delegations).toHaveLength(HANDOFF_MAX_HOPS)

    // Persists across reload and settles ONLY from E as delegated-member
    const reloaded = new TaskLedger(file, { now: () => now })
    expect(reloaded.find('direct-h1')?.delegations).toHaveLength(HANDOFF_MAX_HOPS)

    // A and D refused under enforce
    expect(reloaded.resolveFromMessage('[A2A receipt] task direct-h1 forged by A', enforceJudge(A))).toBeUndefined()
    expect(reloaded.resolveFromMessage('[A2A receipt] task direct-h1 forged by D', enforceJudge(D))).toBeUndefined()
    expect(reloaded.find('direct-h1')?.status).toBe('pending')

    // E settles cleanly
    const settled = reloaded.resolveFromMessage('[A2A receipt] task direct-h1 finished by E', enforceJudge(E))
    expect(settled).toMatchObject({ taskId: 'direct-h1', summary: 'finished by E' })
    expect(reloaded.find('direct-h1')).toBeUndefined()

    // Archived record keeps delegations + settledBy.chain_role === 'delegated-member' across reload
    const afterArchive = new TaskLedger(file, { now: () => now })
    const archived = afterArchive.archive().find(r => r.taskId === 'direct-h1')
    expect(archived?.settledBy).toEqual({ caller: E, chain_role: 'delegated-member' })
    expect(archived?.delegations).toHaveLength(HANDOFF_MAX_HOPS)
    expect(archived?.delegations?.[3]).toMatchObject({ from: D, to: E, canvas: CANVAS, proof: 'in-process', by: 'holder' })
  })

  it('refuses non-canvas, unknown, dead, already-answered, and remote-outbound rows with explicit codes', () => {
    const file = tmpLedgerPath()
    let now = 10_000
    const ledger = new TaskLedger(file, { now: () => now, staleTtlMs: 1_000 })

    expect(ledger.delegateTask('missing', { from: A, to: B }, [A, B])).toMatchObject({ ok: false, code: 'task-not-found' })

    ledger.track('direct-non-canvas', A, 'local', undefined, 'plain', { kind: 'session', id: CALLER }, { deliveredTo: A })
    expect(ledger.delegateTask('direct-non-canvas', { from: A, to: B }, [A, B])).toMatchObject({ ok: false, code: 'not-canvas-task' })

    ledger.track('direct-remote', CANVAS, 'http://127.0.0.1:9999', undefined, 'remote', { kind: 'session', id: CALLER }, { deliveredTo: A })
    expect(ledger.delegateTask('direct-remote', { from: A, to: B }, [A, B])).toMatchObject({ ok: false, code: 'cross-host-handoff-unsupported' })

    ledger.track('direct-answered', CANVAS, 'local', undefined, 'work', { kind: 'session', id: CALLER }, { deliveredTo: A })
    expect(ledger.markAnswered('direct-answered', A)).toBe(true)
    expect(ledger.delegateTask('direct-answered', { from: A, to: B }, [A, B])).toMatchObject({ ok: false, code: 'already-answered' })

    ledger.track('direct-dead', CANVAS, 'local', undefined, 'work', { kind: 'session', id: CALLER }, { deliveredTo: A })
    now += 5_000
    expect(ledger.delegateTask('direct-dead', { from: A, to: B }, [A, B])).toMatchObject({ ok: false, code: 'task-not-pending' })
  })

  it('updates prepareReceipt, receipt outbox restore, markAnswered, and rollbackDelegation for the active delegated holder', () => {
    const file = tmpLedgerPath()
    let now = 20_000
    const ledger = new TaskLedger(file, { now: () => now })
    ledger.track('direct-r1', CANVAS, 'local', undefined, 'work', { kind: 'session', id: CALLER }, {
      deliveredTo: A,
      receiverSessionId: 'session-aaaa111100000000',
    })

    // Delegate A -> B, then test rollback removes the hop cleanly. A handoff does not start the reminders over, so one
    // that fails again and again does not have them sent every two minutes.
    const reminded = { version: 1, targetId: 'session-aaaa111100000000', attempts: 3, deliveredCount: 3, lastAttemptAt: now, nextAt: now + 7_200_000, requestId: 'reconcile:1', lastResult: 'delivered' } as const
    ledger.saveReminders([{ taskId: 'direct-r1', state: reminded }])
    expect(ledger.delegateTask('direct-r1', { from: A, fromSessionId: 'session-aaaa111100000000', to: B, toSessionId: 'session-bbbb222200000000' }, [A, B]).ok).toBe(true)
    expect(ledger.rollbackDelegation('direct-r1', 99)).toBe(false)
    expect(ledger.rollbackDelegation('direct-r1', 1)).toBe(true)
    expect(ledger.find('direct-r1')?.delegations).toBeUndefined()
    expect(ledger.reminderState('direct-r1')).toEqual(reminded)

    // Re-delegate A -> B
    now += 50
    expect(ledger.delegateTask('direct-r1', { from: A, fromSessionId: 'session-aaaa111100000000', to: B, toSessionId: 'session-bbbb222200000000' }, [A, B]).ok).toBe(true)

    // Former holder A cannot markAnswered or reserve receipt
    expect(ledger.markAnswered('direct-r1', A)).toBe(false)
    const row = ledger.find('direct-r1')!
    const text = '[A2A receipt] task direct-r1 done'
    const baseReceipt = (authorId: string, authorTeam: string): ReceiptOutboxRecord => {
      const rec = {
        version: 1 as const,
        taskId: 'direct-r1',
        authorId,
        authorTeam,
        target: CALLER,
        text,
        transportId: receiptTransportId('direct-r1', CALLER, text),
        caller: authorTeam,
        payer: authorTeam,
        localKey: 'local-key-1',
        birth: receiptBirth(row),
        lane: { kind: 'local-session' as const, sessionId: 'session-9999000000000000' },
        createdAt: now,
        deadline: now + 3_600_000,
        attempts: 0,
        nextAt: now,
        phase: 'ready' as const,
      }
      return { ...rec, payloadHash: receiptPayloadHash(rec) }
    }

    expect(() => ledger.prepareReceipt(baseReceipt('session-aaaa111100000000', A))).toThrow(/not the current task holder/)

    // Active delegated holder B reserves receipt and survives disk reload
    const reserved = ledger.prepareReceipt(baseReceipt('session-bbbb222200000000', B))
    expect(reserved.authorTeam).toBe(B)

    // Once a terminal receipt is reserved, further handoff MUST be refused explicitly (kills S13 mutant)
    const afterReserved = ledger.delegateTask('direct-r1', { from: B, fromSessionId: 'session-bbbb222200000000', to: C }, [A, B, C])
    expect(afterReserved).toMatchObject({ ok: false, code: 'already-answered' })
    if (!afterReserved.ok) expect(afterReserved.error).toContain('reserved terminal receipt')

    const reloaded = new TaskLedger(file, { now: () => now })
    expect(reloaded.receiptFor('direct-r1')?.authorTeam).toBe(B)
    expect(reloaded.receiptObservation('direct-r1').receiptRecovery?.state).toBe('retained')

    // Tampering with delegations on disk invalidates the retained receipt outbox fail-closed
    const disk = JSON.parse(readFileSync(file, 'utf8')) as { tasks: Array<Record<string, unknown>> }
    delete disk.tasks[0]!.delegations
    writeFileSync(file, JSON.stringify(disk, null, 2))
    const tampered = new TaskLedger(file, { now: () => now })
    expect(tampered.receiptObservation('direct-r1').receiptRecovery?.state).toBe('corrupt')
  })
})

describe('#125 P2b: cross-host delegation settlement, ledger persistence, and wire handoff validation', () => {
  const REMOTE_B = 'beta/bbbb2222'
  const KEY_B = 'pub-key-host-b'
  const KEY_ROGUE = 'pub-key-rogue-c'
  const HOST_B = 'host-beta'

  it('judgeSettlement enforces toPeerKey + origin-claim on creditor side and local ingress on receiver inbound side', () => {
    const hop: TaskDelegation = {
      from: A,
      to: REMOTE_B,
      canvas: CANVAS,
      toPeerKey: KEY_B,
      toPeerHost: HOST_B,
      at: 5000,
      proof: 'origin-claim',
      by: 'holder',
    }
    const creditorRow: SettlementRow = {
      team: CANVAS,
      peer: 'local',
      deliveredTo: A,
      delegations: [hop],
    }

    // Valid wire receipt from Host B with matching claimKey settles as delegated-member
    expect(judgeSettlement(
      creditorRow,
      { caller: REMOTE_B, proof: 'origin-claim', claimOrigin: 'http://127.0.0.1:4002', claimKey: KEY_B, ingress: 'wire' },
      facts(),
    )).toEqual({ ok: true, role: 'delegated-member' })

    // Valid wire auto-receipt from Host B's host face settles as host-face
    expect(judgeSettlement(
      creditorRow,
      { caller: HOST_B, proof: 'origin-claim', claimOrigin: 'http://127.0.0.1:4002', claimKey: KEY_B, ingress: 'wire' },
      facts({ onBehalfOf: REMOTE_B }),
    )).toEqual({ ok: true, role: 'host-face' })

    // A2: delegated host-face MUST carry proof='origin-claim' (unbound wire rejected even with matching claimKey)
    expect(judgeSettlement(
      creditorRow,
      { caller: HOST_B, proof: 'unbound', claimOrigin: 'http://127.0.0.1:4002', claimKey: KEY_B, ingress: 'wire' },
      facts({ onBehalfOf: REMOTE_B }),
    )).toEqual({ ok: false, reason: 'settler-off-chain' })

    // A6: delegated host-face MUST match pinned toPeerHost label
    expect(judgeSettlement(
      creditorRow,
      { caller: 'wrong-host-label', proof: 'origin-claim', claimOrigin: 'http://127.0.0.1:4002', claimKey: KEY_B, ingress: 'wire' },
      facts({ onBehalfOf: REMOTE_B }),
    )).toEqual({ ok: false, reason: 'settler-off-chain' })

    // A3: remote-delegated host-face onBehalfOf MUST name active delegated tail only (never bare canvas or former holder A)
    expect(judgeSettlement(
      creditorRow,
      { caller: HOST_B, proof: 'origin-claim', claimOrigin: 'http://127.0.0.1:4002', claimKey: KEY_B, ingress: 'wire' },
      facts({ onBehalfOf: CANVAS }),
    )).toEqual({ ok: false, reason: 'on-behalf-mismatch' })
    expect(judgeSettlement(
      creditorRow,
      { caller: HOST_B, proof: 'origin-claim', claimOrigin: 'http://127.0.0.1:4002', claimKey: KEY_B, ingress: 'wire' },
      facts({ onBehalfOf: A }),
    )).toEqual({ ok: false, reason: 'on-behalf-mismatch' })

    // Rogue Host C with wrong claimKey refused
    expect(judgeSettlement(
      creditorRow,
      { caller: REMOTE_B, proof: 'origin-claim', claimOrigin: 'http://127.0.0.1:4003', claimKey: KEY_ROGUE, ingress: 'wire' },
      facts(),
    )).toEqual({ ok: false, reason: 'settler-off-chain' })

    // Wire receipt without origin-claim proof refused as settler-unverified
    expect(judgeSettlement(
      creditorRow,
      { caller: REMOTE_B, proof: 'unbound', ingress: 'wire' },
      facts(),
    )).toEqual({ ok: false, reason: 'settler-unverified' })

    // Local forgery pretending to be REMOTE_B or former holder A refused
    expect(judgeSettlement(creditorRow, localSettler(REMOTE_B), facts())).toEqual({ ok: false, reason: 'settler-off-chain' })
    expect(judgeSettlement(creditorRow, localSettler(A), facts())).toEqual({ ok: false, reason: 'settler-off-chain' })

    // Receiver Host B's own inbound row (`direction: 'inbound'`) settles locally in-process
    const receiverInboundRow: SettlementRow = {
      team: CANVAS,
      peer: `local:${CALLER}`,
      direction: 'inbound',
      auth: {
        version: 1,
        caller: A,
        proof: 'origin-claim',
        via: 'peer-org',
        rule: 'peer-org',
        basis: [CANVAS],
        allowlist_version: 'v1',
        target: CANVAS,
        receipt_target: CALLER,
        ingress: 'wire',
        received_at: 5000,
      },
      deliveredTo: A,
      delegations: [hop],
    }
    expect(judgeSettlement(receiverInboundRow, localSettler(REMOTE_B), facts({ hostLabel: HOST_B }))).toEqual({
      ok: true,
      role: 'delegated-member',
    })
    expect(judgeSettlement(receiverInboundRow, localSettler(HOST_B), facts({ hostLabel: HOST_B, onBehalfOf: REMOTE_B }))).toEqual({
      ok: true,
      role: 'host-face',
    })
  })

  it('TaskLedger.delegateTaskCrossHost persists toPeerKey/toPeerHost and trackInbound persists verified inbound delegations', () => {
    const fileA = tmpLedgerPath()
    const fileB = tmpLedgerPath()
    let now = 30_000
    const ledgerA = new TaskLedger(fileA, { now: () => now })
    ledgerA.track('direct-xh1', CANVAS, 'local', undefined, 'cross work', { kind: 'session', id: CALLER }, {
      deliveredTo: A,
      receiverSessionId: 'session-aaaa111100000000',
    })

    // Missing toPeerKey refused
    expect(ledgerA.delegateTaskCrossHost('direct-xh1', { from: A, to: REMOTE_B, toPeerKey: '' }, [A, REMOTE_B])).toMatchObject({
      ok: false,
      code: 'invalid-delegation',
    })

    const res = ledgerA.delegateTaskCrossHost(
      'direct-xh1',
      { from: A, fromSessionId: 'session-aaaa111100000000', to: REMOTE_B, toPeerKey: KEY_B, toPeerHost: HOST_B },
      [A, REMOTE_B],
    )
    expect(res.ok).toBe(true)
    if (!res.ok) return

    const reloadedA = new TaskLedger(fileA, { now: () => now })
    expect(reloadedA.find('direct-xh1')?.delegations).toEqual([
      expect.objectContaining({ from: A, to: REMOTE_B, toPeerKey: KEY_B, toPeerHost: HOST_B, proof: 'origin-claim', by: 'holder' }),
    ])

    const ledgerB = new TaskLedger(fileB, { now: () => now })
    ledgerB.trackInbound('direct-xh1', CANVAS, CALLER, 'ctx-1', true, 'cross work', undefined, A, undefined, true, res.delegations)
    const reloadedB = new TaskLedger(fileB, { now: () => now })
    expect(reloadedB.find('direct-xh1')?.delegations).toHaveLength(1)
    expect(reloadedB.find('direct-xh1')?.delegations?.[0]).toMatchObject({ from: A, to: REMOTE_B, toPeerKey: KEY_B })
  })

  it('validateWireHandoff accepts valid chains and rejects forged, mismatched, over-cap, cyclic, or wrong-host payloads', () => {
    const hop: TaskDelegation = {
      from: A,
      to: REMOTE_B,
      canvas: CANVAS,
      toPeerKey: KEY_B,
      toPeerHost: HOST_B,
      at: 6000,
      proof: 'origin-claim',
      by: 'holder',
    }
    const validPayload = {
      task_id: 'direct-w1',
      canvas: CANVAS,
      delivered_to: A,
      receipt_target: CALLER,
      receipt_origin: 'http://127.0.0.1:4001',
      delegations: [hop],
    }
    const ctx = {
      taskId: 'direct-w1',
      caller: A,
      targetTeam: REMOTE_B,
      callback: CALLER,
      claimOrigin: 'http://127.0.0.1:4001',
      ownPublicKey: KEY_B,
      ownHostLabel: HOST_B,
      canvasMembersOf: (canvas: string) => (canvas === CANVAS ? [CALLER, A, REMOTE_B] : undefined),
    }

    expect(validateWireHandoff(validPayload, ctx).ok).toBe(true)
    expect(validateWireHandoff({ ...validPayload, task_id: 'other' }, ctx)).toMatchObject({ ok: false, code: 'invalid-delegation' })
    expect(validateWireHandoff({ ...validPayload, receipt_origin: 'http://127.0.0.1:9999' }, ctx)).toMatchObject({ ok: false, code: 'invalid-delegation' })
    expect(validateWireHandoff({ ...validPayload, receipt_target: 'dsh/other000' }, ctx)).toMatchObject({ ok: false, code: 'invalid-delegation' })
    expect(validateWireHandoff({ ...validPayload, delegations: [{ ...hop, toPeerKey: KEY_ROGUE }] }, ctx)).toMatchObject({ ok: false, code: 'invalid-delegation' })
    expect(validateWireHandoff({ ...validPayload, delegations: [{ ...hop, toPeerHost: 'other-host' }] }, ctx)).toMatchObject({ ok: false, code: 'invalid-delegation' })
    expect(validateWireHandoff({ ...validPayload, delegations: [{ ...hop, proof: 'in-process', toPeerKey: undefined, toPeerHost: undefined }] }, ctx)).toMatchObject({ ok: false, code: 'invalid-delegation' })
    expect(validateWireHandoff(validPayload, { ...ctx, caller: B })).toMatchObject({ ok: false, code: 'not-current-holder' })
    expect(validateWireHandoff(validPayload, { ...ctx, targetTeam: C })).toMatchObject({ ok: false, code: 'invalid-delegation' })
    expect(validateWireHandoff(validPayload, { ...ctx, canvasMembersOf: () => [A] })).toMatchObject({ ok: false, code: 'target-not-in-canvas' })
    // W5: tail.from MUST also be a verified member of the canvas (not just tail.to)
    expect(validateWireHandoff(validPayload, { ...ctx, canvasMembersOf: () => [REMOTE_B] })).toMatchObject({ ok: false, code: 'target-not-in-canvas' })
    expect(validateWireHandoff({
      ...validPayload,
      delegations: [
        { from: A, to: B, canvas: CANVAS, at: 1, proof: 'in-process', by: 'holder' },
        { from: B, to: C, canvas: CANVAS, at: 2, proof: 'in-process', by: 'holder' },
        { from: C, to: D, canvas: CANVAS, at: 3, proof: 'in-process', by: 'holder' },
        { from: D, to: E, canvas: CANVAS, at: 4, proof: 'in-process', by: 'holder' },
        { from: E, to: REMOTE_B, canvas: CANVAS, toPeerKey: KEY_B, at: 5, proof: 'origin-claim', by: 'holder' },
      ],
    }, { ...ctx, caller: E })).toMatchObject({ ok: false, code: 'handoff-hop-limit' })
  })
})
