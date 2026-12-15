// @vitest-environment node
/**
 * #990: memory & collection upper-bound regression suite.
 *
 * Verifies the concrete unbounded structures found by V8 heap snapshot diffs (S0 -> S1 -> S2) on a long-running
 * multi-member SuperagentHost stay strictly bounded WITHOUT losing in-flight state:
 *   1. `stateRetention` archives & prunes dead threads alongside old tickets/triggers/decisions/outbox, preserving
 *      busy, recent (`lastAt ?? createdAt`), unparseable, subscribed, and referenced (including non-pending outbox
 *      and `trigger.channel.thread`) threads; proves threads-only plans rewrite disk (`markMutated(2)`) and that
 *      pruned threads re-hydrate cleanly on new triggers (lifecycle equivalence).
 *   2. `MemberExecutor` per-assignment caches (`inputSentSeq`, `chainSent`, `retries`, `cardInputs`, `deferredIdle`,
 *      `resuming`, `refused`) drop to 0 after normal completion (including `deliverAgain` -> `binding===undefined`
 *      races, transient retries, and refused deliveries), while preserving active in-flight entries across `save()`
 *      for `bindings`, `parked`, `waiting`, `unbound`, `assigning`, `delivering`, and `beingPrepared`.
 *   3. `SuperagentHost` tracking sets (`yglReminded`, `acknowledgedCardNotices`, `handedOver`) enforce their FIFO cap
 *      by evicting ONLY ended/settled entries and NEVER evicting live in-flight state; `ProgressReceipts.gone` is
 *      pushed past `PROGRESS_RECORD_CAP` (500) and stays bounded at 500.
 *   4. Multi-wave host runs with periodic retention keep persisted state size, thread counts, and V8 heap bounded.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MemberExecutor } from '../../src/superagent/host/executor.ts'
import { ProgressReceipts } from '../../src/superagent/host/progress.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { planStateRetention, retentionCounts, type RetentionInput } from '../../src/superagent/host/state-retention.ts'
import { applyStateRetention } from '../../src/superagent/host/state-retention-runner.ts'
import { JsonRepositories, type StoredMessage } from '../../src/superagent/host/store.ts'
import type { Ticket, Trigger } from '../../src/superagent/upstream/dsh-superagent/src/core/index.ts'

const DAY = 86_400_000
const T0 = Date.parse('2026-12-15T00:00:00.000Z')
const ago = (days: number): string => new Date(T0 - days * DAY).toISOString()

describe('#990 dead-thread retention in planStateRetention, store.prune & lifecycle equivalence', () => {
  const mkTicket = (id: string, endedDays?: number, extra: Record<string, unknown> = {}) => ({
    id, title: id, decisionId: `d-${id}`, mandate: {}, channels: [], assignments: [], inputs: [], undelivered: [],
    createdAt: ago(10),
    ...(endedDays !== undefined ? { ended: { at: ago(endedDays), by: 'host', outcome: 'done' } } : {}),
    ...extra,
  }) as unknown as Ticket

  const mkThread = (key: string, daysAgo: number, extra: Record<string, unknown> = {}) => ({
    key,
    ref: { source: 'workbench', id: key.replace(/^[^:]+:/, '') },
    createdAt: ago(daysAgo),
    lastAt: ago(daysAgo),
    subscriptions: [],
    correlated: [],
    pending: [],
    meta: {},
    ...extra,
  }) as never

  const mkTrigger = (id: string, daysAgo: number, threadId: string, extra: Record<string, unknown> = {}) => ({
    id, source: 'workbench', threads: threadId === '' ? [] : [{ source: 'workbench', id: threadId }],
    actor: { source: 'workbench', id: 'owner' }, human: true, at: ago(daysAgo), text: 'req', meta: {},
    ...extra,
  }) as unknown as Trigger

  const mkDecision = (id: string, daysAgo: number, threadKey: string, ticketId?: string) => ({
    id, evalId: `e-${id}`, threadKey, triggerIds: [], policyVersion: '1', at: ago(daysAgo), kind: 'accept', reason: [], strength: 'strong',
    ...(ticketId !== undefined ? { ticketId } : {}),
  }) as never

  const mkOutbox = (id: string, status: StoredMessage['status'], daysAgo: number, thread: string, ticketId?: string): StoredMessage => ({
    message: { id, channel: { source: 'workbench', thread, address: {} }, text: 'ok', kind: 'reply', ...(ticketId !== undefined ? { ticketId } : {}) },
    status,
    queuedAt: ago(daysAgo),
    ...(status === 'sent' ? { sentAt: ago(daysAgo) } : {}),
  })

  it('prunes old dead threads while keeping busy, recent (lastAt overrides old createdAt), outbox-referenced, channel-thread-referenced, and subscribed threads', () => {
    const input: RetentionInput = {
      tickets: [
        mkTicket('tk-gone', 5),
        mkTicket('tk-open'),
        mkTicket('tk-mentions', undefined, { channels: [{ source: 'workbench', thread: 'workbench:th-mentioned', address: {} }] }),
      ],
      triggers: [
        mkTrigger('tr-recent', 1, 'th-recent-trigger'),
        // Kept trigger whose `threads` is empty and only `channel.thread` references the thread (kills T10)
        mkTrigger('tr-chan-only', 1, '', { channel: { source: 'workbench', thread: 'workbench:th-chan-only', address: {} } }),
        mkTrigger('tr-old', 5, 'th-dead'),
      ],
      dispositions: [],
      decisions: [
        mkDecision('dec-recent', 1, 'workbench:th-kept-dec'),
        mkDecision('dec-old', 5, 'workbench:th-dead', 'tk-gone'),
      ],
      outbox: [
        mkOutbox('msg-pending', 'pending', 5, 'workbench:th-kept-outbox'),
        // Recent non-pending outbox row (not in pendingText/keptTicketText) referencing a thread (kills T8)
        mkOutbox('msg-recent-sent', 'sent', 1, 'workbench:th-sent-outbox'),
        mkOutbox('msg-old', 'sent', 5, 'workbench:th-dead', 'tk-gone'),
      ],
      threads: [
        mkThread('workbench:th-dead', 5, { subscriptions: ['tk-gone'] }),
        mkThread('workbench:th-recent', 1),
        // Created 10 days ago, but lastAt was 1 day ago: must stay because `lastAt ?? createdAt` is recent (kills T3)
        mkThread('workbench:th-old-created-recent-last', 10, { lastAt: ago(1) }),
        mkThread('workbench:th-busy-pending', 5, { pending: ['tr-wait'] }),
        mkThread('workbench:th-busy-eval', 5, { evaluating: { triggerIds: ['tr-eval'], primary: 'tr-eval', at: ago(5) } }),
        mkThread('workbench:th-subscribed', 5, { subscriptions: ['tk-open'] }),
        mkThread('workbench:th-context', 5, { context: ['tk-open'] }),
        mkThread('workbench:th-kept-dec', 5),
        mkThread('workbench:th-recent-trigger', 5),
        mkThread('workbench:th-chan-only', 5),
        mkThread('workbench:th-kept-outbox', 5),
        mkThread('workbench:th-sent-outbox', 5),
        mkThread('workbench:th-mentioned', 5),
        mkThread('workbench:th-bad-date', 5, { lastAt: 'not-a-date', createdAt: 'not-a-date' }),
      ],
    }

    const plan = planStateRetention(input, { now: T0, keepMs: 2 * DAY })
    expect(plan.threads).toEqual(['workbench:th-dead'])
    expect(retentionCounts(plan).threads).toBe(1)
  })

  it('persists a threads-only prune to disk (kills T13/T15) and re-hydrates a pruned thread cleanly on new activity (lifecycle equivalence)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-990-thread-only-'))
    const statePath = join(root, 'state.json')
    const threadId = 'wb-00000000-0000-4000-8000-000000000001'
    const threadKey = `workbench:${threadId}`
    const store = new JsonRepositories(statePath)
    store.atomic(() => {
      store.threads.save(mkThread(threadKey, 5))
    })

    // Threads-only retention plan (zero tickets/triggers/decisions/outbox) MUST still archive, markMutated(2), and rewrite disk
    const res = applyStateRetention(store, { root, now: T0, keepDays: 2 })
    expect(res).toMatchObject({ pruned: true, tickets: 0, triggers: 0, decisions: 0, outbox: 0, threads: 1 })
    expect(store.threads.list()).toEqual([])

    const reloaded = new JsonRepositories(statePath)
    expect(reloaded.loadError).toBeUndefined()
    expect(reloaded.threads.list()).toEqual([])

    // Lifecycle equivalence: a new request arriving on the exact same thread key after pruning seamlessly recreates it
    const host = new SuperagentHost({
      home: root,
      stateDir: root,
      now: () => new Date(T0 + 1000).toISOString(),
      logger: { info: () => undefined, warn: () => undefined },
      deliverToSession: () => true,
      sessionName: (id: string) => id,
      canvasTeam: () => ({ local: ['session-r', 'session-m1'], remote: [] }),
      interval: () => () => undefined,
    } as never)
    try {
      const filed = host.request('follow-up after prune', threadId)
      expect(filed.ok).toBe(true)
      expect(host.store.threads.get(threadKey)).toBeDefined()
    } finally {
      await host.stop()
    }
  })

  it('archives pruned threads into state-<day>.jsonl and keeps state.json thread count bounded across hundreds of cycles', () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-990-threads-'))
    const store = new JsonRepositories(join(root, 'state.json'))
    store.atomic(() => {
      for (let i = 0; i < 300; i++) {
        const key = `workbench:wb-old-${String(i)}`
        const tid = `tk-old-${String(i)}`
        store.tickets.save(mkTicket(tid, 5))
        store.threads.save(mkThread(key, 5, { subscriptions: [tid] }))
      }
      store.tickets.save(mkTicket('tk-live'))
      store.threads.save(mkThread('workbench:wb-live', 0.1, { subscriptions: ['tk-live'] }))
    })
    const beforeSize = statSync(join(root, 'state.json')).size

    const res = applyStateRetention(store, { root, now: T0, keepDays: 2 })
    expect(res).toMatchObject({ pruned: true, tickets: 300, threads: 300 })
    expect(store.threads.list().map(t => t.key)).toEqual(['workbench:wb-live'])
    expect(statSync(join(root, 'state.json')).size).toBeLessThan(beforeSize / 10)

    const archives = readdirSync(join(root, 'archive'))
    expect(archives).toHaveLength(1)
    const archivedThreads = readFileSync(join(root, 'archive', archives[0]!), 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { kind: string; row: { key?: string } })
      .filter(line => line.kind === 'thread')
    expect(archivedThreads).toHaveLength(300)
    expect(archivedThreads[0]?.row.key).toBe('workbench:wb-old-0')

    const second = applyStateRetention(store, { root, now: T0, keepDays: 2 })
    expect(second).toMatchObject({ pruned: false, tickets: 0, threads: 0, reason: 'nothing-to-prune' })
  })
})

describe('#990 MemberExecutor per-assignment cache cleanup & in-flight preservation', () => {
  const makeTicket = (tid: string, aid: string, i: number, noteId?: string): Ticket => ({
    id: tid,
    title: `T${String(i)}`,
    decisionId: `d-${String(i)}`,
    origin: { triggerId: `tr-${String(i)}`, triggerIds: [`tr-${String(i)}`] },
    mandate: {
      scope: 's',
      strength: 'explicit',
      basis: { via: 'direct' },
      actor: { source: 'workbench', id: 'owner' },
    } as never,
    channels: [],
    assignments: [{ id: aid, state: 'running', startedAt: new Date(T0 + i * 1000).toISOString() } as never],
    inputs: noteId ? [{ id: noteId, kind: 'note', text: 'extra context', at: new Date(T0 + i * 1000).toISOString() }] : [],
    undelivered: noteId ? [noteId] : [],
    createdAt: new Date(T0 + i * 1000).toISOString(),
    updatedAt: new Date(T0 + i * 1000).toISOString(),
  } as unknown as Ticket)

  it('clears inputSentSeq, chainSent (including deliver early-return race C10/C14), retries (C11), and refused (C12) after completion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-990-exec-'))
    const tickets = new Map<string, Ticket>()
    let deliverImpl: (member: string, text: string, kind: 'assign' | 'input' | 'stop', ticketId: string) => boolean | Promise<boolean> = () => true
    const engine = {
      deliveryFailed: () => undefined,
      inputsDelivered: (ticketId: string, _assignmentId: string, inputIds: string[]) => {
        const t = tickets.get(ticketId)
        if (t) t.undelivered = t.undelivered.filter(id => !inputIds.includes(id))
      },
      report: () => undefined,
      assignmentStarted: (ticketId: string, assignmentId: string) => {
        const t = tickets.get(ticketId)
        const a = t?.assignments.find(item => item.id === assignmentId)
        if (a) a.state = 'running' as never
      },
    }
    const exec = new MemberExecutor({
      path: join(dir, 'executor.json'),
      members: () => ['session-m1', 'session-m2'],
      repoOf: () => undefined,
      deliver: (m, txt, kind, tid) => deliverImpl(m, txt, kind, tid),
      engine: () => engine as never,
      reportFor: () => undefined,
      ticket: id => tickets.get(id),
      trigger: () => undefined,
      logger: { info: () => undefined, warn: () => undefined },
    })

    // 1. Direct C14/C10 test: deferred first deliver() holds `delivering`, second deliver() sets `deliverAgain`,
    //    first resolves setting `chainSent` and queueing the next deliver() microtask, then binding leaves `bindings`
    //    WITHOUT save() so ONLY the early-return `this.chainSent.delete(assignment.id)` in deliver() clears it!
    let releaseDeliver!: (ok: boolean) => void
    deliverImpl = (_m, _t, kind) => kind === 'input' ? new Promise<boolean>(r => { releaseDeliver = r }) : true
    const tkRace = makeTicket('tk-race', 'as-race', 1, 'n-race-1')
    tickets.set(tkRace.id, tkRace)
    exec.rebindRunning(tkRace, tkRace.assignments[0]!, 'session-m1', 'active')
    exec.deliver(tkRace, tkRace.assignments[0]!)
    await Promise.resolve()
    // Queue second pass while first is in-flight -> sets deliverAgain
    exec.deliver(tkRace, tkRace.assignments[0]!)
    await Promise.resolve()
    // Complete first pass (sets chainSent and schedules microtask)
    releaseDeliver(true)
    await Promise.resolve()
    await Promise.resolve()
    // Simulate binding disappearing right before queued deliver() microtask runs (without calling save())
    ;(exec as unknown as { bindings: unknown[] }).bindings = []
    await new Promise(r => setTimeout(r, 10))
    expect(exec.inMemoryCacheSizes().chainSent).toBe(0)
    // Now recover() cleans inputSentSeq for ended tk-race
    tkRace.assignments[0]!.state = 'ended' as never
    tkRace.ended = { at: new Date(T0 + 2000).toISOString(), by: 'host', outcome: 'completed' } as never
    exec.recover()
    expect(exec.inMemoryCacheSizes().inputSentSeq).toBe(0)

    // 2. C11 test: populate `retries` via transient memberError, then complete -> retries cleared to 0
    deliverImpl = () => true
    const tkRetry = makeTicket('tk-retry', 'as-retry', 2)
    tickets.set(tkRetry.id, tkRetry)
    exec.rebindRunning(tkRetry, tkRetry.assignments[0]!, 'session-m1', 'active')
    exec.memberError('session-m1', new Error('ECONNRESET'))
    expect(exec.inMemoryCacheSizes().retries).toBe(1)
    tkRetry.assignments[0]!.state = 'ended' as never
    tkRetry.ended = { at: new Date(T0 + 3000).toISOString(), by: 'host', outcome: 'completed' } as never
    exec.recover()
    expect(exec.inMemoryCacheSizes().retries).toBe(0)

    // 3. C12 test: populate `refused` via refused launch delivery, then end ticket -> refused cleared to 0
    deliverImpl = () => false
    const tkRefused = makeTicket('tk-refused', 'as-refused', 3)
    tkRefused.assignments[0]!.state = 'pending' as never
    tickets.set(tkRefused.id, tkRefused)
    exec.start(tkRefused, tkRefused.assignments[0]!)
    await new Promise(r => setTimeout(r, 15))
    expect(exec.inMemoryCacheSizes().refused).toBe(1)
    tkRefused.assignments[0]!.state = 'ended' as never
    tkRefused.ended = { at: new Date(T0 + 4000).toISOString(), by: 'host', outcome: 'completed' } as never
    exec.recover()
    expect(exec.inMemoryCacheSizes().refused).toBe(0)

    // 4. Bulk 120 completed tickets with inputs -> every per-assignment cache returns to 0
    deliverImpl = () => true
    for (let i = 10; i < 130; i++) {
      const tk = makeTicket(`tk-${String(i)}`, `as-${String(i)}`, i, `note-${String(i)}`)
      tickets.set(tk.id, tk)
      exec.rebindRunning(tk, tk.assignments[0]!, i % 2 === 0 ? 'session-m1' : 'session-m2', 'active')
      exec.deliver(tk, tk.assignments[0]!)
      await new Promise(r => setTimeout(r, 0))
      tk.assignments[0]!.state = 'ended' as never
      tk.ended = { at: new Date(T0 + i * 1000 + 500).toISOString(), by: 'host', outcome: 'completed' } as never
      exec.recover()
    }
    expect(exec.inMemoryCacheSizes()).toEqual({
      inputSentSeq: 0, chainSent: 0, retries: 0, cardInputs: 0, deferredIdle: 0, resuming: 0, refused: 0,
    })
  })

  it('preserves in-flight caches across save() for parked (C3), waiting (C4), unbound (C5), assigning (C6), delivering (C7), and beingPrepared (C8)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-990-inflight-'))
    const tickets = new Map<string, Ticket>()
    let releaseAssign!: (ok: boolean) => void
    let releaseDeliver!: (ok: boolean) => void
    let releasePrepare!: (res: { ok: boolean; output: string }) => void
    let refuseAssignFor: string | undefined
    const engine = {
      deliveryFailed: () => undefined,
      inputsDelivered: (ticketId: string, _assignmentId: string, inputIds: string[]) => {
        const t = tickets.get(ticketId)
        if (t) t.undelivered = t.undelivered.filter(id => !inputIds.includes(id))
      },
      report: () => undefined,
      assignmentStarted: (ticketId: string, assignmentId: string) => {
        const t = tickets.get(ticketId)
        const a = t?.assignments.find(item => item.id === assignmentId)
        if (a) a.state = 'running' as never
      },
    }
    let prepareEnabled = false
    const exec = new MemberExecutor({
      path: join(dir, 'executor.json'),
      members: () => ['session-m1', 'session-m2', 'session-m3', 'session-m4', 'session-m5'],
      repoOf: () => undefined,
      workspaceOf: () => dir,
      prepare: () => (prepareEnabled ? { command: 'echo ok', timeoutMs: 5_000 } : undefined),
      runPrepare: () => new Promise(r => { releasePrepare = r }),
      deliver: (_m, _t, kind, tid) => {
        if (kind === 'assign' && tid === refuseAssignFor) return false
        if (kind === 'assign' && tid === 'tk-assigning') return new Promise<boolean>(r => { releaseAssign = r })
        if (kind === 'input' && tid === 'tk-delivering') return new Promise<boolean>(r => { releaseDeliver = r })
        return true
      },
      engine: () => engine as never,
      reportFor: () => undefined,
      ticket: id => tickets.get(id),
      trigger: () => undefined,
      logger: { info: () => undefined, warn: () => undefined },
    })

    // C8: beingPrepared (in-flight prepare command) — start first so prepareEnabled can be turned off before C4/C6
    prepareEnabled = true
    const tkPrep = makeTicket('tk-prep', 'as-prep', 6)
    tkPrep.assignments[0]!.state = 'pending' as never
    tickets.set(tkPrep.id, tkPrep)
    exec.start(tkPrep, tkPrep.assignments[0]!)
    await new Promise(r => setTimeout(r, 10))
    prepareEnabled = false
    ;(exec as unknown as { cardInputs: Map<string, string[]> }).cardInputs.set('as-prep', ['in-1'])

    // C3: parked assignment with inputSentSeq
    const tkParked = makeTicket('tk-parked', 'as-parked', 1, 'n-p')
    tickets.set(tkParked.id, tkParked)
    exec.rebindRunning(tkParked, tkParked.assignments[0]!, 'session-m2', 'parked')
    ;(exec as unknown as { inputSentSeq: Map<string, number> }).inputSentSeq.set('as-parked', 101)

    // C4: waiting assignment with `refused` reason (`delivery-refused`)
    refuseAssignFor = 'tk-waiting'
    const tkWaiting = makeTicket('tk-waiting', 'as-waiting', 2)
    tkWaiting.assignments[0]!.state = 'pending' as never
    tickets.set(tkWaiting.id, tkWaiting)
    exec.start(tkWaiting, tkWaiting.assignments[0]!)
    await new Promise(r => setTimeout(r, 15))
    expect(exec.queued().find(q => q.ticketId === 'tk-waiting')?.reason).toBe('delivery-refused')

    // C5: unbound assignment with preserved cache
    const tkUnbound = makeTicket('tk-unbound', 'as-unbound', 3)
    tkUnbound.assignments[0]!.report = { state: 'blocked', summary: 'waiting on owner', at: new Date(T0).toISOString() } as never
    tickets.set(tkUnbound.id, tkUnbound)
    exec.rebindRunning(tkUnbound, tkUnbound.assignments[0]!, 'session-m3', 'active')
    ;(exec as unknown as { inputSentSeq: Map<string, number> }).inputSentSeq.set('as-unbound', 102)
    const unboundRes = exec.unbindBlocked({ ticketId: tkUnbound.id, actor: 'owner', reason: 'blocked', at: new Date(T0).toISOString() })
    expect(unboundRes.ok).toBe(true)
    ;(exec as unknown as { inputSentSeq: Map<string, number> }).inputSentSeq.set('as-unbound', 103)

    // C6: assigning (in-flight assign card delivery; keep refuseAssignFor='tk-waiting' so C4 stays refused)
    const tkAssigning = makeTicket('tk-assigning', 'as-assigning', 4)
    tkAssigning.assignments[0]!.state = 'pending' as never
    tickets.set(tkAssigning.id, tkAssigning)
    exec.start(tkAssigning, tkAssigning.assignments[0]!)
    await new Promise(r => setTimeout(r, 15))
    ;(exec as unknown as { retries: Map<string, number> }).retries.set('as-assigning', 1)

    // C7: delivering (in-flight input delivery)
    const tkDelivering = makeTicket('tk-delivering', 'as-delivering', 5, 'n-d')
    tickets.set(tkDelivering.id, tkDelivering)
    exec.rebindRunning(tkDelivering, tkDelivering.assignments[0]!, 'session-m4', 'active')
    exec.deliver(tkDelivering, tkDelivering.assignments[0]!)
    await new Promise(r => setTimeout(r, 10))
    ;(exec as unknown as { chainSent: Map<string, number> }).chainSent.set('as-delivering', 55)

    // Drop bindings for assigning/delivering/beingPrepared to verify each in-flight set independently protects its caches (C6/C7/C8)
    const internal = exec as unknown as { bindings: Array<{ assignmentId: string }> }
    internal.bindings = internal.bindings.filter(b => b.assignmentId !== 'as-assigning' && b.assignmentId !== 'as-delivering' && b.assignmentId !== 'as-prep')

    // Trigger a real save() via an unrelated ticket — EVERY in-flight entry (C3–C8) MUST survive!
    const tkOther = makeTicket('tk-other', 'as-other', 7)
    tickets.set(tkOther.id, tkOther)
    exec.rebindRunning(tkOther, tkOther.assignments[0]!, 'session-m5', 'parked')

    const maps = exec as unknown as {
      inputSentSeq: Map<string, number>
      refused: Map<string, unknown>
      retries: Map<string, number>
      chainSent: Map<string, number>
      cardInputs: Map<string, string[]>
    }
    expect(maps.inputSentSeq.get('as-parked')).toBe(101)
    expect(maps.refused.has('as-waiting')).toBe(true)
    expect(exec.queued().find(q => q.ticketId === 'tk-waiting')?.reason).toBe('delivery-refused')
    expect(maps.inputSentSeq.get('as-unbound')).toBe(103)
    expect(maps.retries.get('as-assigning')).toBe(1)
    expect(maps.chainSent.get('as-delivering')).toBe(55)
    expect(maps.cardInputs.get('as-prep')).toEqual(['in-1'])

    // Cleanly settle deferred promises
    releaseAssign(true)
    releaseDeliver(true)
    releasePrepare({ ok: true, output: 'ok' })
    await new Promise(r => setTimeout(r, 10))
  })
})

describe('#990 SuperagentHost in-flight-protected bounded sets, ProgressReceipts.gone cap & multi-wave heap ceiling', () => {
  it('bounds yglReminded without ever evicting an open in-flight ticket awaiting re-report, bounds acknowledgedCardNotices (H3), and presses ProgressReceipts.gone to PROGRESS_RECORD_CAP=500 (P1)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sa-990-sets-'))
    const host = new SuperagentHost({
      home,
      stateDir: join(home, 'superagent'),
      now: () => new Date(T0).toISOString(),
      logger: { info: () => undefined, warn: () => undefined },
      deliverToSession: () => true,
      sessionName: (id: string) => id,
      hasTool: () => true,
      interval: () => () => undefined,
    } as never)

    // Seed one LIVE open ticket that receives its one-time ygl reminder
    host.store.atomic(() => {
      host.store.tickets.save({
        id: 'tk-open-ygl', title: 'open work', decisionId: 'd-ygl',
        origin: { triggerId: 'tr-ygl', triggerIds: ['tr-ygl'] }, mandate: {}, channels: [],
        assignments: [{ id: 'as-ygl', state: 'running', startedAt: new Date(T0).toISOString() }],
        inputs: [{ id: 'card-notice:decided:card-live:0:2026-12-15T00:00:00Z', kind: 'note', text: 'stop hand', at: new Date(T0).toISOString() }],
        undelivered: [], createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(),
      } as never)
    })
    expect(host.yglReadyRefusal('session-m1', 'tk-open-ygl', 'ready', [])).toMatchObject({ ok: false, code: 'ygl-record' })

    // Drive 2,600 ended/historical ticket reminders -> cap enforced at 2,048 AND live ticket tk-open-ygl is NEVER evicted!
    for (let i = 0; i < 2_600; i++) {
      host.yglReadyRefusal('session-m1', `tk-ended-ygl-${String(i)}`, 'ready', [])
    }
    expect(host.inMemoryCacheSizes().yglReminded).toBeLessThanOrEqual(2_048)
    // Second ready report on the live in-flight ticket MUST pass (undefined = no repeat ygl-record refusal!)
    expect(host.yglReadyRefusal('session-m1', 'tk-open-ygl', 'ready', [])).toBeUndefined()

    // H3: press acknowledgedCardNotices past 2,048 while preserving live open ticket's notice
    const recordAck = (host as unknown as { recordAcknowledgedCardNotice: (k: string) => void; acknowledgedCardNotices: Set<string> })
    const liveAckKey = 'session-m1\0card-notice:decided:card-live:0:2026-12-15T00:00:00Z'
    recordAck.recordAcknowledgedCardNotice(liveAckKey)
    for (let i = 0; i < 2_300; i++) {
      recordAck.recordAcknowledgedCardNotice(`session-m1\0card-notice:decided:card-old-${String(i)}:0:2026-12-15T00:00:00Z`)
    }
    expect(host.inMemoryCacheSizes().acknowledgedCardNotices).toBeLessThanOrEqual(2_048)
    expect(recordAck.acknowledgedCardNotices.has(liveAckKey)).toBe(true)

    // P1: press ProgressReceipts.gone past PROGRESS_RECORD_CAP (500) with 520 live open tasks returning 'gone'
    const store = new JsonRepositories('')
    store.atomic(() => {
      for (let i = 0; i < 520; i++) {
        const tid = `tk-g-${String(i)}`
        const trId = `tr-g-${String(i)}`
        const task = `task-gone-${String(i)}`
        store.triggers.save({
          id: trId, source: 'a2a', threads: [{ source: 'a2a', id: `th-g-${String(i)}` }],
          actor: { source: 'a2a', id: 'peer' }, human: false, at: new Date(T0).toISOString(), text: 'work',
          channel: { source: 'a2a', thread: `a2a:th-g-${String(i)}`, address: { task } }, meta: {},
        } as never)
        store.tickets.save({
          id: tid, title: 'work', decisionId: `d-g-${String(i)}`, origin: { triggerId: trId, triggerIds: [trId] },
          mandate: {}, channels: [], assignments: [{ id: `a-g-${String(i)}`, state: 'running', startedAt: new Date(T0).toISOString() }],
          inputs: [], undelivered: [], createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(),
        } as never)
      }
    })
    const progress = new ProgressReceipts({
      store,
      a2a: { progress: async () => 'gone' } as never,
      on: () => true,
      answered: () => false,
      seatOf: () => undefined,
      queueAhead: () => 0,
      load: () => undefined,
      save: () => undefined,
      nowMs: () => T0,
      logger: { info: () => undefined, warn: () => undefined },
    })
    progress.tick()
    await new Promise(r => setTimeout(r, 40))
    // Must cap exactly at PROGRESS_RECORD_CAP (500), never growing to 520 (kills P1)
    expect(progress.goneSize()).toBe(500)

    // Ending all tickets except the last one and running tick() prunes all ended tasks from `gone`
    store.atomic(() => {
      for (let i = 0; i < 519; i++) {
        const tk = store.tickets.get(`tk-g-${String(i)}`)!
        tk.ended = { at: new Date(T0 + 1000).toISOString(), by: 'host', outcome: 'completed' } as never
        store.tickets.save(tk)
      }
      // Add one fresh open task so tick() runs prune()
      store.triggers.save({
        id: 'tr-g-fresh', source: 'a2a', threads: [{ source: 'a2a', id: 'th-g-fresh' }],
        actor: { source: 'a2a', id: 'peer' }, human: false, at: new Date(T0 + 2000).toISOString(), text: 'fresh',
        channel: { source: 'a2a', thread: 'a2a:th-g-fresh', address: { task: 'task-gone-fresh' } }, meta: {},
      } as never)
      store.tickets.save({
        id: 'tk-g-fresh', title: 'fresh', decisionId: 'd-g-fresh', origin: { triggerId: 'tr-g-fresh', triggerIds: ['tr-g-fresh'] },
        mandate: {}, channels: [], assignments: [{ id: 'a-g-fresh', state: 'running', startedAt: new Date(T0 + 2000).toISOString() }],
        inputs: [], undelivered: [], createdAt: new Date(T0 + 2000).toISOString(), updatedAt: new Date(T0 + 2000).toISOString(),
      } as never)
    })
    progress.tick()
    await new Promise(r => setTimeout(r, 20))
    expect(progress.goneSize()).toBe(2)
  })

  it('converges yglReminded and acknowledgedCardNotices immediately on ticket close after all-active overflow (>2,048) without waiting for new writes', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sa-990-all-active-'))
    const host = new SuperagentHost({
      home,
      stateDir: join(home, 'superagent'),
      now: () => new Date(T0).toISOString(),
      logger: { info: () => undefined, warn: () => undefined },
      deliverToSession: () => true,
      sessionName: (id: string) => id,
      hasTool: () => true,
      interval: () => () => undefined,
    } as never)

    const ACTIVE = 2_060
    const sharedNoticeId = 'card-notice:superseded:card-shared:card-next'
    const sharedAckKey = `session-m1\0${sharedNoticeId}`
    const internal = host as unknown as {
      recordAcknowledgedCardNotice: (k: string) => void
      acknowledgedCardNotices: Set<string>
    }
    const at = new Date(T0).toISOString()

    // Create 2,060 open tickets exceeding BOUNDED_SET_CAP (2,048); tickets 0 and 1 also share one stop-hand notice.
    host.store.atomic(() => {
      for (let i = 0; i < ACTIVE; i++) {
        const inputs = [
          { id: `card-notice:decided:card-a-${String(i)}:0:t`, kind: 'note', text: 'stop hand', at },
          ...(i < 2 ? [{ id: sharedNoticeId, kind: 'note', text: 'shared stop hand', at }] : []),
        ]
        host.store.tickets.save({
          id: `tk-active-${String(i)}`, title: `active ${String(i)}`, decisionId: `d-a-${String(i)}`,
          origin: { triggerId: `tr-a-${String(i)}`, triggerIds: [`tr-a-${String(i)}`] },
          mandate: { scope: 's', strength: 'explicit', basis: { via: 'direct' }, actor: { source: 'workbench', id: 'owner' } },
          channels: [],
          assignments: [{ id: `as-a-${String(i)}`, state: 'running', startedAt: at }],
          inputs, undelivered: [], createdAt: at, updatedAt: at,
        } as never)
      }
    })

    for (let i = 0; i < ACTIVE; i++) {
      expect(host.yglReadyRefusal('session-m1', `tk-active-${String(i)}`, 'ready', [])).toMatchObject({ ok: false, code: 'ygl-record' })
      internal.recordAcknowledgedCardNotice(`session-m1\0card-notice:decided:card-a-${String(i)}:0:t`)
    }
    internal.recordAcknowledgedCardNotice(sharedAckKey)

    // Bound contract: max(2,048, activeEntries) — all live entries are preserved while open.
    expect(host.inMemoryCacheSizes().yglReminded).toBe(ACTIVE)
    expect(host.inMemoryCacheSizes().acknowledgedCardNotices).toBe(ACTIVE + 1)

    // Closing ticket 0 reclaims its own entries immediately while preserving the shared notice still live on ticket 1.
    host.stopTicket('tk-active-0', 'done')
    expect(host.inMemoryCacheSizes().yglReminded).toBe(ACTIVE - 1)
    expect(host.inMemoryCacheSizes().acknowledgedCardNotices).toBe(ACTIVE)
    expect(internal.acknowledgedCardNotices.has(sharedAckKey)).toBe(true)

    // Closing ticket 1 reclaims both its own notice and the now-unreferenced shared notice immediately.
    host.stopTicket('tk-active-1', 'done')
    expect(host.inMemoryCacheSizes().yglReminded).toBe(ACTIVE - 2)
    expect(host.inMemoryCacheSizes().acknowledgedCardNotices).toBe(ACTIVE - 2)
    expect(internal.acknowledgedCardNotices.has(sharedAckKey)).toBe(false)

    // Close all remaining open tickets via real host.stopTicket (batched in one atomic disk flush) with ZERO new reminder/ack writes and ZERO extra pass() calls.
    host.store.atomic(() => {
      for (let i = 2; i < ACTIVE; i++) {
        host.stopTicket(`tk-active-${String(i)}`, 'done')
      }
    })

    // Immediate in-place convergence back down below 2,048 (to 0) with no subsequent write needed.
    expect(host.inMemoryCacheSizes().yglReminded).toBe(0)
    expect(host.inMemoryCacheSizes().acknowledgedCardNotices).toBe(0)

    await host.stop()
  })

  it('protects pending handedOver messages across capacity pressure without duplicate delivery and converges without new writes after settlement', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sa-990-handed-over-'))
    let deliverCount = 0
    const host = new SuperagentHost({
      home,
      stateDir: join(home, 'superagent'),
      now: () => new Date(T0).toISOString(),
      logger: { info: () => undefined, warn: () => undefined },
      deliverToSession: () => { deliverCount += 1; return { ok: true, messageId: `m-${String(deliverCount)}` } },
      sessionLoaded: () => true,
      sessionName: (id: string) => id,
      interval: () => () => undefined,
    } as never)

    const at = new Date(T0).toISOString()
    host.store.atomic(() => {
      host.store.triggers.save({
        id: 'tr-ho-1', source: 'workbench', threads: [{ source: 'workbench', id: 'wb-ho-1' }],
        actor: { source: 'workbench', id: 'member:session-m1' }, human: false, at, text: 'ask', meta: {},
      } as never)
      host.store.messages.save({
        message: {
          id: 'msg-persist-fail',
          channel: { source: 'workbench', thread: 'workbench:wb-ho-1', address: { trigger: 'tr-ho-1' } },
          text: 'reply body',
          kind: 'reply',
        },
        status: 'pending',
        queuedAt: at,
      })
    })

    // First delivery succeeds, but persisting status='sent' throws -> message stays pending & recorded in handedOver.
    const origAtomic = host.store.atomic.bind(host.store)
    let failOnce = true
    host.store.atomic = (<T>(fn: () => T): T => {
      if (failOnce) { failOnce = false; throw new Error('disk full') }
      return origAtomic(fn)
    }) as typeof host.store.atomic

    const internal = host as unknown as {
      deliverWorkbenchProposerReply: (row: unknown) => void
      recordHandedOver: (id: string) => void
      handedOver: Set<string>
    }
    internal.deliverWorkbenchProposerReply(host.store.messages.get('msg-persist-fail'))
    expect(deliverCount).toBe(1)
    expect(host.store.messages.get('msg-persist-fail')?.status).toBe('pending')
    expect(internal.handedOver.has('msg-persist-fail')).toBe(true)

    // Restore atomic writes, then press handedOver past 2,048 with settled entries -> pending msg-persist-fail MUST survive!
    host.store.atomic = origAtomic
    for (let i = 0; i < 2_500; i++) {
      internal.recordHandedOver(`msg-settled-${String(i)}`)
    }
    expect(host.inMemoryCacheSizes().handedOver).toBeLessThanOrEqual(2_048)
    expect(internal.handedOver.has('msg-persist-fail')).toBe(true)

    // Next pass settles status='sent' WITHOUT re-delivering (deliverCount remains 1) and removes msg-persist-fail immediately.
    host.pass()
    expect(deliverCount).toBe(1)
    expect(host.store.messages.get('msg-persist-fail')?.status).toBe('sent')
    expect(internal.handedOver.has('msg-persist-fail')).toBe(false)

    // All-active overflow (>2,048 simultaneously pending in handedOver) -> all drop -> pass() converges <= 2,048 with zero new writes.
    const OVER = 2_060
    host.store.atomic(() => {
      for (let i = 0; i < OVER; i++) {
        host.store.messages.save({
          message: {
            id: `msg-over-${String(i)}`,
            channel: { source: 'workbench', thread: 'workbench:wb-ho-1', address: { trigger: 'tr-ho-1' } },
            text: 'pending',
            kind: 'reply',
          },
          status: 'pending',
          queuedAt: at,
        })
      }
    })
    for (let i = 0; i < OVER; i++) internal.recordHandedOver(`msg-over-${String(i)}`)
    expect(host.inMemoryCacheSizes().handedOver).toBe(OVER)

    host.store.atomic(() => {
      for (let i = 0; i < OVER; i++) {
        const row = host.store.messages.get(`msg-over-${String(i)}`)!
        host.store.messages.save({ ...row, status: 'dropped', droppedAt: at, reason: 'withdrawn' })
      }
    })
    host.pass()
    expect(host.inMemoryCacheSizes().handedOver).toBeLessThanOrEqual(2_048)

    await host.stop()
  })

  it('keeps state.json size, thread count, executor caches, and V8 heap bounded across repeated multi-day waves', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sa-990-waves-'))
    const stateDir = join(home, 'superagent')
    let nowMs = T0
    const timers: Array<{ fn: () => void; ms: number }> = []
    const host = new SuperagentHost({
      home,
      stateDir,
      stateKeepDays: 2,
      now: () => new Date(nowMs).toISOString(),
      logger: { info: () => undefined, warn: () => undefined },
      deliverToSession: () => true,
      sessionName: (id: string) => id,
      canvasTeam: () => ({ local: ['session-r', 'session-m1', 'session-m2'], remote: [] }),
      interval: (fn: () => void, ms: number) => { timers.push({ fn, ms }); return () => undefined },
    } as never)
    await host.start()

    const payload = 'WORK_ITEM_PAYLOAD_'.repeat(60)
    const runWave = (wave: number, count: number): void => {
      host.store.atomic(() => {
        for (let i = 0; i < count; i++) {
          const id = `w${String(wave)}-${String(i)}`
          const at = new Date(nowMs).toISOString()
          const thKey = `workbench:wb-${id}`
          host.store.triggers.save({
            id: `tr-${id}`, source: 'workbench', threads: [{ source: 'workbench', id: `wb-${id}` }],
            actor: { source: 'workbench', id: 'owner' }, human: true, at, text: `${id} ${payload}`, meta: {},
          } as never)
          host.store.threads.save({
            key: thKey, ref: { source: 'workbench', id: `wb-${id}` }, createdAt: at, lastAt: at,
            subscriptions: [`tk-${id}`], correlated: [], pending: [], meta: {},
          } as never)
          host.store.decisions.save({
            id: `dec-${id}`, evalId: `ev-${id}`, threadKey: thKey, triggerIds: [`tr-${id}`],
            policyVersion: '1', at, kind: 'accept', reason: [], strength: 'strong', ticketId: `tk-${id}`,
          } as never)
          host.store.tickets.save({
            id: `tk-${id}`, title: `T ${id}`, decisionId: `dec-${id}`, origin: { triggerId: `tr-${id}`, triggerIds: [`tr-${id}`] },
            mandate: { scope: payload } as never, channels: [], assignments: [{ id: `as-${id}`, state: 'ended', startedAt: at } as never],
            inputs: [], undelivered: [], createdAt: at, updatedAt: at,
            ended: { at, by: 'host', outcome: 'completed' },
          } as never)
          host.store.messages.save({
            message: { id: `msg-${id}`, channel: { source: 'workbench', thread: thKey, address: {} }, text: payload, kind: 'reply', ticketId: `tk-${id}` },
            status: 'sent', queuedAt: at, sentAt: at,
          })
        }
      })
    }

    try {
      const retentionTimer = timers.find(t => t.ms === 3_600_000)
      expect(retentionTimer).toBeDefined()

      runWave(1, 200)
      nowMs += 3 * DAY
      retentionTimer!.fn()
      const wave1StateBytes = statSync(join(stateDir, 'state.json')).size
      expect(host.store.threads.list().length).toBe(0)
      expect(host.store.tickets.list().length).toBe(0)
      expect(existsSync(join(stateDir, 'archive'))).toBe(true)

      const heapBefore = process.memoryUsage().heapUsed
      for (let w = 2; w <= 4; w++) {
        runWave(w, 200)
        nowMs += 3 * DAY
        retentionTimer!.fn()
      }
      const heapAfter = process.memoryUsage().heapUsed
      const wave4StateBytes = statSync(join(stateDir, 'state.json')).size

      const retained = host.store.retentionInput()
      expect(retained.threads.length).toBe(0)
      expect(retained.tickets.length).toBe(0)
      expect(retained.triggers.length).toBe(0)
      expect(retained.decisions.length).toBe(0)
      expect(retained.outbox.length).toBe(0)
      expect(wave4StateBytes).toBe(wave1StateBytes)
      expect(heapAfter - heapBefore).toBeLessThan(32 * 1024 * 1024)
    } finally {
      await host.stop()
    }
  })
})
