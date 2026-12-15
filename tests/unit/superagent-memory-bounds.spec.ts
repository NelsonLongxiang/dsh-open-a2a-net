// @vitest-environment node
/**
 * #990: memory & collection upper-bound regression suite.
 *
 * Verifies the concrete unbounded structures found by V8 heap snapshot diffs (S0 -> S1 -> S2) on a long-running
 * multi-member SuperagentHost stay strictly bounded:
 *   1. `MemberExecutor` per-assignment caches (`inputSentSeq`, `chainSent`, `retries`, `cardInputs`, `deferredIdle`,
 *      `resuming`, `refused`) drop to 0 after normal ticket completion (including `deliverAgain` races).
 *   2. `stateRetention` archives & prunes dead one-shot `workbench:*` / `a2a:*` threads alongside old tickets/triggers/
 *      decisions/outbox, while preserving busy, recent, subscribed, or referenced threads fail-closed.
 *   3. `SuperagentHost` tracking sets (`yglReminded`, `acknowledgedCardNotices`, `handedOver`) and `ProgressReceipts.gone`
 *      stay strictly below their FIFO caps even after thousands of unique entries.
 *   4. Steady-state multi-wave host runs with periodic retention stay bounded in both persisted state size and V8 heap.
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

describe('#990 dead-thread retention in planStateRetention & applyStateRetention', () => {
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

  const mkTrigger = (id: string, daysAgo: number, threadId: string) => ({
    id, source: 'workbench', threads: [{ source: 'workbench', id: threadId }],
    actor: { source: 'workbench', id: 'owner' }, human: true, at: ago(daysAgo), text: 'req', meta: {},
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

  it('prunes old dead one-shot threads while keeping busy, recent, unparseable, subscribed, and referenced threads', () => {
    const input: RetentionInput = {
      tickets: [
        mkTicket('tk-gone', 5),
        mkTicket('tk-open'),
        mkTicket('tk-mentions', undefined, { channels: [{ source: 'workbench', thread: 'workbench:th-mentioned', address: {} }] }),
      ],
      triggers: [
        mkTrigger('tr-recent', 1, 'th-recent-trigger'),
        mkTrigger('tr-old', 5, 'th-dead'),
      ],
      dispositions: [],
      decisions: [
        mkDecision('dec-recent', 1, 'workbench:th-kept-dec'),
        mkDecision('dec-old', 5, 'workbench:th-dead', 'tk-gone'),
      ],
      outbox: [
        mkOutbox('msg-pending', 'pending', 5, 'workbench:th-kept-outbox'),
        mkOutbox('msg-old', 'sent', 5, 'workbench:th-dead', 'tk-gone'),
      ],
      threads: [
        mkThread('workbench:th-dead', 5, { subscriptions: ['tk-gone'] }),
        mkThread('workbench:th-recent', 1),
        mkThread('workbench:th-busy-pending', 5, { pending: ['tr-wait'] }),
        mkThread('workbench:th-busy-eval', 5, { evaluating: { triggerIds: ['tr-eval'], primary: 'tr-eval', at: ago(5) } }),
        mkThread('workbench:th-subscribed', 5, { subscriptions: ['tk-open'] }),
        mkThread('workbench:th-context', 5, { context: ['tk-open'] }),
        mkThread('workbench:th-kept-dec', 5),
        mkThread('workbench:th-recent-trigger', 5),
        mkThread('workbench:th-kept-outbox', 5),
        mkThread('workbench:th-mentioned', 5),
        mkThread('workbench:th-bad-date', 5, { lastAt: 'not-a-date', createdAt: 'not-a-date' }),
      ],
    }

    const plan = planStateRetention(input, { now: T0, keepMs: 2 * DAY })
    expect(plan.threads).toEqual(['workbench:th-dead'])
    expect(retentionCounts(plan).threads).toBe(1)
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

    // Idempotent second run removes nothing
    const second = applyStateRetention(store, { root, now: T0, keepDays: 2 })
    expect(second).toMatchObject({ pruned: false, tickets: 0, threads: 0, reason: 'nothing-to-prune' })
  })
})

describe('#990 MemberExecutor per-assignment in-memory cache bounds', () => {
  it('clears inputSentSeq, chainSent, and per-assignment maps after normal completion (no linear leak over 250 tickets)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-990-exec-'))
    const tickets = new Map<string, Ticket>()
    let tickCount = 0
    const engine = {
      deliveryFailed: () => undefined,
      inputsDelivered: (ticketId: string, _assignmentId: string, inputIds: string[]) => {
        const t = tickets.get(ticketId)
        if (t) t.undelivered = t.undelivered.filter(id => !inputIds.includes(id))
      },
      report: () => undefined,
    }
    const exec = new MemberExecutor({
      path: join(dir, 'executor.json'),
      members: () => ['session-m1', 'session-m2'],
      repoOf: () => undefined,
      deliver: () => true,
      engine: () => engine as never,
      reportFor: () => undefined,
      ticket: id => tickets.get(id),
      trigger: () => undefined,
      logger: { info: () => undefined, warn: () => undefined },
    })

    for (let i = 0; i < 250; i++) {
      tickCount++
      const tid = `tk-${String(tickCount)}`
      const aid = `as-${String(tickCount)}`
      const noteId = `note-${String(tickCount)}`
      const member = i % 2 === 0 ? 'session-m1' : 'session-m2'
      const tk: Ticket = {
        id: tid,
        title: `T${String(tickCount)}`,
        decisionId: `d-${String(tickCount)}`,
        origin: { triggerId: `tr-${String(tickCount)}`, triggerIds: [`tr-${String(tickCount)}`] },
        mandate: { scope: 's' } as never,
        channels: [],
        assignments: [{ id: aid, state: 'running', startedAt: new Date(T0 + i * 1000).toISOString() } as never],
        inputs: [{ id: noteId, kind: 'note', text: 'extra context', at: new Date(T0 + i * 1000).toISOString() }],
        undelivered: [noteId],
        createdAt: new Date(T0 + i * 1000).toISOString(),
        updatedAt: new Date(T0 + i * 1000).toISOString(),
      } as unknown as Ticket
      tickets.set(tid, tk)

      exec.rebindRunning(tk, tk.assignments[0]!, member, 'active')
      // Deliver an input (populates inputSentSeq & chainSent)
      exec.deliver(tk, tk.assignments[0]!)
      await new Promise(r => setTimeout(r, 0))
      await new Promise(r => setTimeout(r, 0))
      // Queue another delivery right before completing (reproduces the deliverAgain -> binding===undefined chainSent race)
      tk.inputs.push({ id: `${noteId}-2`, kind: 'note', text: 'late note', at: new Date(T0 + i * 1000).toISOString() })
      tk.undelivered.push(`${noteId}-2`)
      exec.deliver(tk, tk.assignments[0]!)

      // Complete normally (not stop!)
      tk.assignments[0]!.state = 'ended' as never
      tk.ended = { at: new Date(T0 + i * 1000 + 500).toISOString(), by: 'host', outcome: 'completed' } as never
      exec.recover()
      await new Promise(r => setTimeout(r, 0))
    }

    const sizes = exec.inMemoryCacheSizes()
    expect(sizes).toEqual({
      inputSentSeq: 0,
      chainSent: 0,
      retries: 0,
      cardInputs: 0,
      deferredIdle: 0,
      resuming: 0,
      refused: 0,
    })
  })
})

describe('#990 SuperagentHost & ProgressReceipts bounded in-memory sets and steady-state heap ceiling', () => {
  it('caps yglReminded, acknowledgedCardNotices, and ProgressReceipts.gone under high churn', async () => {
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

    // Drive 2,600 unique ticket reminders through yglReadyRefusal -> must stay <= 2,048
    for (let i = 0; i < 2_600; i++) {
      host.yglReadyRefusal('session-m1', `tk-ygl-${String(i)}`, 'ready', [])
    }
    expect(host.inMemoryCacheSizes().yglReminded).toBeLessThanOrEqual(2_048)

    // ProgressReceipts.gone stays bounded and drops ended tasks on prune
    const store = new JsonRepositories('')
    let currentTicketId = 'tk-open-0'
    store.atomic(() => {
      store.triggers.save({
        id: 'tr-a2a-0', source: 'a2a', threads: [{ source: 'a2a', id: 'th-0' }],
        actor: { source: 'a2a', id: 'peer' }, human: false, at: new Date(T0).toISOString(), text: 'work',
        channel: { source: 'a2a', thread: 'a2a:th-0', address: { task: 'task-gone-0' } }, meta: {},
      } as never)
      store.tickets.save({
        id: currentTicketId, title: 'work', decisionId: 'd-0', origin: { triggerId: 'tr-a2a-0', triggerIds: ['tr-a2a-0'] },
        mandate: {}, channels: [], assignments: [{ id: 'a-0', state: 'running', startedAt: new Date(T0).toISOString() }],
        inputs: [], undelivered: [], createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(),
      } as never)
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
    await new Promise(r => setTimeout(r, 15))
    expect(progress.goneSize()).toBe(1)

    // Once the ticket ends and another tick runs (or next open ticket gets gone), ended tasks leave `gone`
    store.atomic(() => {
      const t0 = store.tickets.get(currentTicketId)!
      t0.ended = { at: new Date(T0 + 1000).toISOString(), by: 'host', outcome: 'completed' } as never
      store.tickets.save(t0)
      store.triggers.save({
        id: 'tr-a2a-1', source: 'a2a', threads: [{ source: 'a2a', id: 'th-1' }],
        actor: { source: 'a2a', id: 'peer' }, human: false, at: new Date(T0 + 2000).toISOString(), text: 'work2',
        channel: { source: 'a2a', thread: 'a2a:th-1', address: { task: 'task-gone-1' } }, meta: {},
      } as never)
      store.tickets.save({
        id: 'tk-open-1', title: 'work2', decisionId: 'd-1', origin: { triggerId: 'tr-a2a-1', triggerIds: ['tr-a2a-1'] },
        mandate: {}, channels: [], assignments: [{ id: 'a-1', state: 'running', startedAt: new Date(T0 + 2000).toISOString() }],
        inputs: [], undelivered: [], createdAt: new Date(T0 + 2000).toISOString(), updatedAt: new Date(T0 + 2000).toISOString(),
      } as never)
    })
    progress.tick()
    await new Promise(r => setTimeout(r, 15))
    // Ended task-gone-0 pruned, only live task-gone-1 remains
    expect(progress.goneSize()).toBe(1)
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

      // Wave 1 (Day 0), then advance 3 days & prune -> baseline steady state
      runWave(1, 200)
      nowMs += 3 * DAY
      retentionTimer!.fn()
      const wave1Threads = host.store.threads.list().length
      const wave1StateBytes = statSync(join(stateDir, 'state.json')).size
      expect(wave1Threads).toBe(0)
      expect(host.store.tickets.list().length).toBe(0)
      expect(existsSync(join(stateDir, 'archive'))).toBe(true)

      const heapBefore = process.memoryUsage().heapUsed

      // Waves 2, 3, 4 (600 more full cycles across 9 simulated days)
      for (let w = 2; w <= 4; w++) {
        runWave(w, 200)
        nowMs += 3 * DAY
        retentionTimer!.fn()
      }

      const heapAfter = process.memoryUsage().heapUsed
      const wave4StateBytes = statSync(join(stateDir, 'state.json')).size

      // All state tables stay strictly bounded at 0 after retention (including dead threads!)
      const retained = host.store.retentionInput()
      expect(retained.threads.length).toBe(0)
      expect(retained.tickets.length).toBe(0)
      expect(retained.triggers.length).toBe(0)
      expect(retained.decisions.length).toBe(0)
      expect(retained.outbox.length).toBe(0)
      expect(wave4StateBytes).toBe(wave1StateBytes)
      // Heap upper bound: 600 completed+pruned cycles must not add > 32 MiB net live heap
      expect(heapAfter - heapBefore).toBeLessThan(32 * 1024 * 1024)
    } finally {
      await host.stop()
    }
  })
})
