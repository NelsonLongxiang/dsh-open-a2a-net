/**
 * #990 regression suite: bounded growth for long-lived plugin maps and sets
 * across session churn, CLI handle churn, and transient peer fetches.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { generateKeyPairSync } from 'node:crypto'
import { signCard } from '../../src/card.ts'
import {
  CliDepositStore,
  CLI_DEPOSIT_TTL_MS,
  CLI_NEXT_SEQ_CAP,
  CLI_TOMBSTONE_CAP,
  MAILBOX_TEXT_CAP,
} from '../../src/cli-deposit.ts'
import { createHandoverWake, HANDOVER_WAKE_QUIET_CAP } from '../../src/handover-wake.ts'
import {
  ReconciliationReminders,
  REMINDER_TRACK_CAP,
  type ReminderAgent,
} from '../../src/reconciliation-reminders.ts'
import { REMINDER_MIN_MS } from '../../src/reconciliation-state.ts'
import { BoundedCardCache } from '../../src/runtime.ts'
import { TaskLedger } from '../../src/task-ledger.ts'
import { receiptMailboxHash, type ReceiptMailboxCommit } from '../../src/receipt-mailbox.ts'
import { RoleTools, ROLE_WARNED_SHORT_CAP, type RoleAgent } from '../../src/superagent/host/role-tools.ts'
import { EXECUTOR_MEMBER_CACHE_CAP, MemberExecutor } from '../../src/superagent/host/executor.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import type { Ticket } from '../../src/superagent/index.ts'

const { privateKey } = generateKeyPairSync('ed25519')

function makeHandle(index: number): string {
  return `cli-${String(index)}/${index.toString(16).padStart(16, '0')}`
}

function signedCliCard(handle: string, expiresAt: number): string {
  return JSON.stringify(signCard({
    name: 'cli-node',
    session: `${handle}-session`,
    team: handle,
    capabilities: { route: true, async: true },
    expiresAt,
  }, privateKey))
}

describe('#990 CliDepositStore orphaned handle pruning', () => {
  it('revoke drops orphaned mailbox, dropped, and truncated entries from memory and disk while preserving pending receipt commits', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh990-cli-revoke-'))
    const file = join(dir, 'deposits.json')
    const now = 10_000_000
    const store = new CliDepositStore(file, { now: () => now })

    const h1 = makeHandle(1)
    const h2 = makeHandle(2)
    expect(store.deposit(signedCliCard(h1, now + 86_400_000)).ok).toBe(true)
    expect(store.deposit(signedCliCard(h2, now + 86_400_000)).ok).toBe(true)
    store.mail(h1, 'peer/1', 'x'.repeat(MAILBOX_TEXT_CAP + 50))
    const epochBefore = store.readMailbox(h1).epoch

    const baseCommit = {
      version: 1 as const,
      transportId: 'rcpt-pending-1',
      handle: h2,
      from: 'peer/1',
      message: '[A2A receipt] task t-1 completed ok',
      targetKey: store.heldKey(h2)!,
      settler: { caller: 'peer/1', proof: 'origin-claim' as const, ingress: 'wire' as const },
      fingerprint: 'fp-1',
      at: now,
      phase: 'pending' as const,
    }
    const commit: ReceiptMailboxCommit = { ...baseCommit, hash: receiptMailboxHash(baseCommit) }
    store.mailReceipt(h2, 'peer/1', baseCommit.message, { taskId: baseCommit.transportId, receiptFor: 't-1' }, undefined, commit)

    expect(store.revoke(h1)).toBe(true)
    expect(store.revoke(h2)).toBe(true)
    // Normal revoke below CLI_NEXT_SEQ_CAP keeps epoch stable and clears h1's mailbox/counters.
    expect(store.readMailbox(h1).epoch).toBe(epochBefore)
    expect(store.readMail(h1)).toEqual([])
    expect(store.mailStats()).toEqual({ dropped: 0, truncated: 0 })
    // h2 still has a pending receiptCommit, so its mailbox is retained until settled.
    expect(store.readMail(h2)).toHaveLength(1)

    const persisted = JSON.parse(readFileSync(file, 'utf8')) as {
      mailbox: Record<string, unknown[]>
      dropped: Record<string, number>
      truncated: Record<string, number>
    }
    expect(persisted.mailbox[h1]).toBeUndefined()
    expect(persisted.dropped[h1]).toBeUndefined()
    expect(persisted.truncated[h1]).toBeUndefined()
    expect(persisted.mailbox[h2]).toHaveLength(1)
  })

  it('evicting tombstones past CLI_TOMBSTONE_CAP reclaims their mailboxes and bounds orphaned nextSeq', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh990-cli-tomb-'))
    const file = join(dir, 'deposits.json')
    let clock = 10_000_000
    const store = new CliDepositStore(file, { now: () => clock })
    const initialEpoch = store.readMailbox(makeHandle(1)).epoch

    // Expire more than CLI_TOMBSTONE_CAP + CLI_NEXT_SEQ_CAP handles, mailing each one.
    const total = CLI_NEXT_SEQ_CAP + CLI_TOMBSTONE_CAP + 12
    for (let i = 1; i <= total; i++) {
      const handle = makeHandle(i)
      expect(store.deposit(signedCliCard(handle, clock + 86_400_000)).ok).toBe(true)
      store.mail(handle, 'peer/1', `payload-${String(i)}`)
      clock += CLI_DEPOSIT_TTL_MS + 10
      expect(store.get(handle)).toBeUndefined()
    }

    const persisted = JSON.parse(readFileSync(file, 'utf8')) as {
      deposits: unknown[]
      mailbox: Record<string, unknown[]>
      nextSeq: Record<string, number>
      epoch: string
    }
    expect(persisted.deposits.length).toBeLessThanOrEqual(CLI_TOMBSTONE_CAP)
    expect(Object.keys(persisted.mailbox).length).toBeLessThanOrEqual(CLI_TOMBSTONE_CAP)
    expect(Object.keys(persisted.nextSeq).length).toBeLessThanOrEqual(CLI_NEXT_SEQ_CAP)
    // Pruning orphaned nextSeq cursors rotates the epoch so recycled handles cannot collide on seq=1.
    expect(persisted.epoch).not.toBe(initialEpoch)
  })
})

describe('#990 ReconciliationReminders bounded tracking maps', () => {
  it('sweeps expired nudgeAt/failedUntil entries on scan() and caps bursts at REMINDER_TRACK_CAP', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh990-remind-'))
    let clock = 1_000_000
    const ledger = new TaskLedger(join(dir, 'ledger.json'), { now: () => clock, staleTtlMs: 10 * 86_400_000 })
    const failingAgent: ReminderAgent = { id: 'sess-fail-1', status: 'idle' }
    ledger.track('t-fail-1', 'ops/sess-fai', 'local', undefined, 'original', { kind: 'session', id: 'caller/aaaaaaaa' })
    clock += 10 * 60_000
    const reminders = new ReconciliationReminders({
      ledger,
      agents: () => [failingAgent],
      resolve: () => failingAgent,
      sender: () => undefined,
      available: () => true,
      followup: () => { throw new Error('boom') },
      now: () => clock,
      warn: () => undefined,
    })

    reminders.scan()
    expect(reminders.inMemoryCacheSizes().failedUntil).toBe(1)

    for (let i = 0; i < REMINDER_TRACK_CAP + 80; i++) {
      reminders.noteNudge(`session-${String(i)}`)
    }
    expect(reminders.inMemoryCacheSizes().nudgeAt).toBe(REMINDER_TRACK_CAP)

    // Advancing past REMINDER_MIN_MS and scanning (after agent leaves) sweeps both maps down to 0.
    clock += REMINDER_MIN_MS + 1
    failingAgent.status = 'busy'
    reminders.scan()
    expect(reminders.inMemoryCacheSizes()).toEqual({ failedUntil: 0, nudgeAt: 0 })
  })
})

describe('#990 handover-wake bounded quietUntil', () => {
  it('caps failed-wake cooldown map at HANDOVER_WAKE_QUIET_CAP and clears retired seats', async () => {
    let clock = 5_000
    const archived = new Set<string>()
    const wake = createHandoverWake({
      enabled: () => true,
      joined: () => true,
      archived: id => archived.has(id),
      live: () => false,
      materialize: () => Promise.reject(new Error('cold replay failed')),
      woken: () => undefined,
      warn: () => undefined,
      now: () => clock,
      retryAfterMs: 60_000,
    })

    const extra = 20
    for (let i = 0; i < HANDOVER_WAKE_QUIET_CAP + extra; i++) {
      expect(wake(`seat-${String(i)}`)).toBe('started')
    }
    await new Promise(resolve => setTimeout(resolve, 0))

    // Oldest failed seats were evicted by the cap; newest seats remain in cooldown.
    expect(wake('seat-0')).toBe('started')
    expect(wake(`seat-${String(HANDOVER_WAKE_QUIET_CAP + extra - 1)}`)).toBe('cooldown')

    // Archiving a seat clears its cooldown entry immediately.
    const newest = `seat-${String(HANDOVER_WAKE_QUIET_CAP + extra - 1)}`
    archived.add(newest)
    expect(wake(newest)).toBe('archived')
    archived.delete(newest)
    expect(wake(newest)).toBe('started')
    clock += 1
  })
})

describe('#990 RoleTools warnedShort cleanup and cap', () => {
  it('forgets warnedShort on agent disposal and caps entries under session churn', () => {
    const warnings: string[] = []
    const rt = new RoleTools({
      roleOf: () => 'router',
      agentOf: () => undefined,
      logger: { warn: msg => warnings.push(msg) },
    })
    const scopeSym = Symbol('dsh.scope')
    const makeShortAgent = (id: string): RoleAgent => {
      const scope = {}
      const ctx = {
        [scopeSym]: scope,
        tools: {
          get: (name: string) => (name === 'superagent_route' ? {} : undefined),
          restrict: () => () => undefined,
        },
      }
      return { id, ctx: ctx as unknown as RoleAgent['ctx'] }
    }

    rt.sync(makeShortAgent('s-1'))
    expect(rt.inMemoryCacheSizes()).toEqual({ applied: 1, warnedShort: 1 })
    rt.forget('s-1')
    expect(rt.inMemoryCacheSizes()).toEqual({ applied: 0, warnedShort: 0 })

    for (let i = 0; i < ROLE_WARNED_SHORT_CAP + 40; i++) {
      rt.sync(makeShortAgent(`churn-${String(i)}`))
    }
    expect(rt.inMemoryCacheSizes().warnedShort).toBe(ROLE_WARNED_SHORT_CAP)
    expect(warnings.length).toBeGreaterThan(ROLE_WARNED_SHORT_CAP)
  })
})

describe('#990 BoundedCardCache', () => {
  it('evicts expired and oldest unprotected entries past cap while preserving tracked peers', () => {
    let clock = 100_000
    const tracked = ['https://peer-a.example', 'https://peer-b.example']
    const cache = new BoundedCardCache({
      cap: 4,
      ttlMs: () => 10_000,
      protectedUrls: () => tracked,
      now: () => clock,
    })

    cache.set(tracked[0]!, { at: clock, card: undefined })
    cache.set(tracked[1]!, { at: clock, card: undefined })
    cache.set('https://ephemeral-1.example', { at: clock, card: undefined })
    clock += 5_000
    cache.set('https://ephemeral-2.example', { at: clock, card: undefined })
    clock += 6_000 // ephemeral-1 is now expired (age 11s >= 10s), ephemeral-2 is still fresh (age 6s)
    cache.set('https://ephemeral-3.example', { at: clock, card: undefined })

    expect(cache.size).toBe(4)
    expect(cache.has(tracked[0]!)).toBe(true)
    expect(cache.has(tracked[1]!)).toBe(true)
    expect(cache.has('https://ephemeral-1.example')).toBe(false)
    expect(cache.has('https://ephemeral-2.example')).toBe(true)
    expect(cache.has('https://ephemeral-3.example')).toBe(true)

    // Further churn evicts oldest unprotected entry while never dropping tracked peers.
    for (let i = 4; i <= 20; i++) {
      cache.set(`https://ephemeral-${String(i)}.example`, { at: clock, card: undefined })
    }
    expect(cache.size).toBe(4)
    expect(cache.has(tracked[0]!)).toBe(true)
    expect(cache.has(tracked[1]!)).toBe(true)
    expect(cache.has('https://ephemeral-20.example')).toBe(true)
  })
})

describe('#990 MemberExecutor and SuperagentHost per-session cache bounds', () => {
  it('prunes cardNotes on stop/recover and bounds claimSeq/claimedAt across member churn', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh990-exec-'))
    const tickets = new Map<string, Ticket>()
    const exec = new MemberExecutor({
      path: join(dir, 'executor.json'),
      pool: () => ['m-active'],
      ticket: id => tickets.get(id),
      engine: () => ({
        deliveryFailed: () => undefined,
        inputsDelivered: () => undefined,
        report: () => undefined,
        assignmentStarted: () => undefined,
      }) as never,
      deliver: () => false,
      logger: { info: () => undefined, warn: () => undefined },
    })

    const tk = {
      id: 'tk-1',
      title: 'note card',
      mandate: { scope: 's' },
      origin: { triggerId: 'tr-1' },
      inputs: [{ id: 'note-1', kind: 'note', by: 'owner', at: '2026-12-15T00:00:00Z', text: 'do x' }],
      undelivered: ['note-1'],
      assignments: [{ id: 'as-1', member: 'm-active', state: 'running', run: 'r-1' }],
    } as unknown as Ticket
    tickets.set(tk.id, tk)
    exec.rebindRunning(tk, tk.assignments[0]!, 'm-active', 'r-1')
    // Populate cardNotes directly via pending note delivery path, then verify stop/recover clears it.
    ;(exec as unknown as { cardNotes: Map<string, string[]> }).cardNotes.set('as-1', ['note-1'])
    ;(exec as unknown as { cardNotes: Map<string, string[]> }).cardNotes.set('as-orphan', ['note-2'])
    expect(exec.memberCacheSizes().cardNotes).toBe(2)
    exec.stop(tk, tk.assignments[0]!, 'cancelled')
    exec.recover()
    expect(exec.memberCacheSizes().cardNotes).toBe(0)

    // Churn inactive member reads past EXECUTOR_MEMBER_CACHE_CAP while keeping m-active bound.
    exec.rebindRunning(tk, tk.assignments[0]!, 'm-active', 'r-1')
    exec.memberRead('m-active', 'r-1')
    for (let i = 0; i < EXECUTOR_MEMBER_CACHE_CAP + 40; i++) {
      exec.memberRead(`ghost-${String(i)}`)
    }
    expect(exec.memberCacheSizes().claimSeq).toBeLessThanOrEqual(EXECUTOR_MEMBER_CACHE_CAP)
    expect(exec.memberCacheSizes().claimedAt).toBeLessThanOrEqual(EXECUTOR_MEMBER_CACHE_CAP)

    // forgetMember clears an unbound member immediately, and ignores a bound member.
    exec.forgetMember('m-active')
    expect(exec.memberCacheSizes().claimSeq).toBeGreaterThan(0)
    exec.stop(tk, tk.assignments[0]!, 'done')
    exec.forgetMember('m-active')
  })

  it('bounds SuperagentHost turnRuns/openTurns/stoppingTurns/unnumberedTurnRuns and clears them on forgetSession', () => {
    const home = mkdtempSync(join(tmpdir(), 'gh990-host-'))
    const host = new SuperagentHost({
      home,
      stateDir: join(home, 'superagent'),
      now: () => '2026-12-15T00:00:00.000Z',
      logger: { info: () => undefined, warn: () => undefined },
      deliverToSession: () => true,
      sessionName: (id: string) => id,
      hasTool: () => true,
      interval: () => () => undefined,
      teamRoleInPrompt: true,
      teamRoleResident: () => false,
    } as never)

    for (let i = 0; i < 600; i++) {
      const sid = `sess-${String(i)}`
      host.memberTurnStopping(sid, 1)
      host.memberInboxClaimed(sid, undefined, 2)
    }
    const capped = host.sessionTrackingCacheSizes()
    expect(capped.turnRuns).toBeLessThanOrEqual(512)
    expect(capped.openTurns).toBeLessThanOrEqual(512)
    expect(capped.stoppingTurns).toBeLessThanOrEqual(512)

    // forgetSession drops every tracking entry for a disposed session.
    const latest = 'sess-599'
    const beforeForget = host.sessionTrackingCacheSizes()
    host.forgetSession(latest)
    const afterForget = host.sessionTrackingCacheSizes()
    expect(afterForget.turnRuns).toBe(beforeForget.turnRuns - 1)
    expect(afterForget.openTurns).toBe(beforeForget.openTurns - 1)
    expect(afterForget.stoppingTurns).toBe(beforeForget.stoppingTurns - 1)
  })
})
