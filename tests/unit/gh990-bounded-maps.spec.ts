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
    store.batch(() => {
      for (let i = 1; i <= total; i++) {
        const handle = makeHandle(i)
        expect(store.deposit(signedCliCard(handle, clock + 86_400_000)).ok).toBe(true)
        store.mail(handle, 'peer/1', `payload-${String(i)}`)
        clock += CLI_DEPOSIT_TTL_MS + 10
        expect(store.get(handle)).toBeUndefined()
      }
    })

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
  it('sweeps expired nudgeAt/failedUntil entries on scan(), evicts dead sessions, and protects live sessions above cap', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh990-remind-'))
    let clock = 1_000_000
    const ledger = new TaskLedger(join(dir, 'ledger.json'), { now: () => clock, staleTtlMs: 10 * 86_400_000 })
    const failingAgent: ReminderAgent = { id: 'sess-fail-1', status: 'idle' }
    let liveAgents: ReminderAgent[] = [failingAgent]
    const warns: string[] = []
    ledger.track('t-fail-1', 'ops/sess-fai', 'local', undefined, 'original', { kind: 'session', id: 'caller/aaaaaaaa' })
    clock += 10 * 60_000
    const reminders = new ReconciliationReminders({
      ledger,
      agents: () => liveAgents,
      resolve: () => failingAgent,
      sender: () => undefined,
      available: () => true,
      followup: () => { throw new Error('boom') },
      now: () => clock,
      warn: code => warns.push(code),
    })

    reminders.scan()
    expect(reminders.inMemoryCacheSizes().failedUntil).toBe(1)

    // Dead/disposed session churn past REMINDER_TRACK_CAP is capped at REMINDER_TRACK_CAP.
    for (let i = 0; i < REMINDER_TRACK_CAP + 80; i++) {
      reminders.noteNudge(`dead-session-${String(i)}`)
    }
    expect(reminders.inMemoryCacheSizes().nudgeAt).toBe(REMINDER_TRACK_CAP)

    // Advancing past REMINDER_MIN_MS and scanning (after agent leaves) sweeps both maps down to 0.
    clock += REMINDER_MIN_MS + 1
    failingAgent.status = 'busy'
    reminders.scan()
    expect(reminders.inMemoryCacheSizes()).toEqual({ failedUntil: 0, nudgeAt: 0 })

    // When live sessions themselves exceed REMINDER_TRACK_CAP, none are deleted and a warning is emitted.
    const liveCount = REMINDER_TRACK_CAP + 20
    liveAgents = Array.from({ length: liveCount }, (_, i) => ({ id: `live-${String(i)}`, status: 'busy' }))
    for (const agent of liveAgents) reminders.noteNudge(String(agent.id))
    expect(reminders.inMemoryCacheSizes().nudgeAt).toBe(liveCount)
    expect(warns).toContain('REMINDER_TRACK_CAP')

    // Once those sessions leave, scan() reclaims dead entries back down to <= REMINDER_TRACK_CAP.
    liveAgents = []
    reminders.scan()
    expect(reminders.inMemoryCacheSizes().nudgeAt).toBe(REMINDER_TRACK_CAP)
  })
})

describe('#990 handover-wake bounded quietUntil', () => {
  it('caps failed-wake cooldown map at HANDOVER_WAKE_QUIET_CAP and clears retired seats', async () => {
    let clock = 5_000
    const archived = new Set<string>()
    const wake = createHandoverWake({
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

  it('keeps ALL in-use SuperagentHost session entries when active sessions exceed cap (warns instead of deleting), and evicts only ended/disposed sessions', () => {
    const home = mkdtempSync(join(tmpdir(), 'gh990-host-'))
    const warnings: string[] = []
    const host = new SuperagentHost({
      home,
      stateDir: join(home, 'superagent'),
      now: () => '2026-12-15T00:00:00.000Z',
      logger: {
        info: () => undefined,
        warn: (fmt: string, ...args: unknown[]) => warnings.push(`${fmt} ${args.map(String).join(' ')}`),
      },
      deliverToSession: () => true,
      sessionName: (id: string) => id,
      hasTool: () => true,
      interval: () => () => undefined,
      teamRoleInPrompt: true,
      teamRoleResident: () => false,
    } as never)

    const recordDelivered = (host as unknown as {
      recordDeliveredSessionMessage: (sid: string, msgId: string, tk: string, run: string) => void
    }).recordDeliveredSessionMessage.bind(host)

    // 1. All-active overflow (> 512 concurrent in-use sessions): ZERO entries deleted across all 4 tables, warning emitted.
    const activeCount = 540
    for (let i = 0; i < activeCount; i++) {
      const sid = `sess-${String(i)}`
      recordDelivered(sid, `msg-${String(i)}`, `tk-${String(i)}`, `run-${String(i)}`)
      // A run's message is known as one while it waits, and while the turn that took it is open.
      if (i === 0) expect([host.carriesRun(sid, 'msg-0'), host.carriesRun(sid, 'another')]).toEqual([true, false])
      host.memberInboxClaimed(sid, `msg-${String(i)}`, 1)
      if (i === 0) expect([host.carriesRun(sid, 'msg-0'), host.carriesRun(sid, 'another')]).toEqual([true, false])
      host.memberTurnStopping(sid, 1)

      const unnumSid = `unnum-${String(i)}`
      recordDelivered(unnumSid, `umsg-${String(i)}`, `utk-${String(i)}`, `urun-${String(i)}`)
      host.memberInboxClaimed(unnumSid, `umsg-${String(i)}`)
    }
    const allActive = host.sessionTrackingCacheSizes()
    expect(allActive.turnRuns).toBe(activeCount)
    expect(allActive.openTurns).toBe(activeCount)
    expect(allActive.stoppingTurns).toBe(activeCount)
    expect(allActive.unnumberedTurnRuns).toBe(activeCount)
    // Earliest active session still retains its exact turn->run attribution.
    expect(host.activeTurnRunOf('sess-0', 'tk-0', 1)).toBe('run-0')
    expect(host.activeTurnRunOf('unnum-0', 'utk-0')).toBe('urun-0')
    for (const table of ['turnRuns', 'openTurns', 'stoppingTurns', 'unnumberedTurnRuns']) {
      expect(warnings.some(line => line.includes(table) && line.includes('above cap') && line.includes('512'))).toBe(true)
    }

    // 2. End turns on sess-1..sess-539 while keeping earliest sess-0 STILL running:
    // ended sessions are evicted so turnRuns converges <= 512, while earliest running sess-0 stays intact.
    for (let i = 1; i < activeCount; i++) {
      host.memberIdle(`sess-${String(i)}`, undefined, 1)
    }
    const afterEnded = host.sessionTrackingCacheSizes()
    expect(afterEnded.turnRuns).toBeLessThanOrEqual(512)
    expect(afterEnded.openTurns).toBe(1)
    expect(afterEnded.stoppingTurns).toBe(1)
    expect(host.activeTurnRunOf('sess-0', 'tk-0', 1)).toBe('run-0')

    // 3. forgetSession drops every tracking entry for a disposed session.
    host.forgetSession('sess-0')
    expect(host.activeTurnRunOf('sess-0', 'tk-0', 1)).toBeUndefined()
    expect(host.sessionTrackingCacheSizes().openTurns).toBe(0)
    expect(host.sessionTrackingCacheSizes().stoppingTurns).toBe(0)
    host.forgetSession('unnum-0')
    expect(host.activeTurnRunOf('unnum-0', 'utk-0')).toBeUndefined()
    expect(host.sessionTrackingCacheSizes().unnumberedTurnRuns).toBe(activeCount - 1)
  })
})
