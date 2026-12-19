// @vitest-environment node
/**
 * #1164: SuperagentHost pass() hot-path — zero full-store structuredClone and dirty-only store persistence.
 *
 * Ensures:
 * 1. JsonRepositories.atomic() only writes state.json when a mutation actually occurred, while keeping full
 *    copy-on-write rollback semantics (including nested transactions and prune()).
 * 2. Steady-state SuperagentHost.pass() ticks (even with an active evaluating thread and hundreds of recent ended
 *    tickets) perform zero disk writes and zero full-history structuredClone scans.
 * 3. Functional parity is preserved for workbench end-receipt notices, A2A acknowledgements, and answered-question
 *    reconciliation.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { JsonRepositories } from '../../src/superagent/host/store.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { A2aReceipts } from '../../src/superagent/host/receipts.ts'
import { ProgressReceipts } from '../../src/superagent/host/progress.ts'
import { DEFAULT_SETTINGS, memberActor } from '../../src/superagent/host/policy.ts'
import type { Thread, Trigger } from '../../src/superagent/upstream/dsh-superagent/src/core/index.ts'

vi.setConfig({ testTimeout: 25_000 })

const canvasOf = (local: readonly string[]) => (name: string) => name === 'team' ? { local, remote: [] } : undefined

function countClones<T>(work: () => T): { result: T; clones: number } {
  let clones = 0
  const original = globalThis.structuredClone
  globalThis.structuredClone = ((...args: Parameters<typeof structuredClone>) => {
    clones += 1
    return original(...args)
  }) as typeof structuredClone
  try {
    return { result: work(), clones }
  } finally {
    globalThis.structuredClone = original
  }
}

function wbTrigger(id: string, thread: string, at: string): Trigger {
  return {
    id,
    source: 'workbench',
    threads: [{ source: 'workbench', id: thread }],
    actor: { source: 'workbench', id: 'owner' },
    human: true,
    addressed: 'direct',
    at,
    text: `wb request ${id}`,
    channel: { source: 'workbench', thread, address: { trigger: id } },
    meta: {},
  }
}

function a2aTrigger(id: string, task: string, at: string): Trigger {
  return {
    id,
    source: 'a2a',
    threads: [{ source: 'a2a', id: `ctx-${id}` }],
    actor: { source: 'a2a', id: 'peer/11111111' },
    human: false,
    addressed: 'direct',
    at,
    text: `a2a request ${id}`,
    channel: { source: 'a2a', thread: `ctx-${id}`, address: { task, caller: 'peer/11111111', context: `ctx-${id}` } },
    meta: {},
  }
}

describe('#1164 JsonRepositories dirty-only atomic persistence & zero-clone helpers', () => {
  it('skips persist() on read-only atomic() and persists on mutating atomic()', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'sa-1164-dirty-')), 'superagent', 'state.json')
    const store = new JsonRepositories(path)

    // Read-only atomic on an empty store must not create state.json.
    store.atomic(() => {
      expect(store.tickets.list()).toEqual([])
      expect(store.threads.active()).toEqual([])
      expect(store.triggers.get('missing')).toBeUndefined()
    })
    expect(existsSync(path)).toBe(false)

    // Mutating atomic must create and persist state.json.
    const at = '2026-12-07T09:00:00.000Z'
    store.atomic(() => {
      store.triggers.save(wbTrigger('t1', 'th1', at))
    })
    expect(existsSync(path)).toBe(true)
    const afterFirst = statSync(path)

    // Repeated read-only atomic() calls must not rewrite the file (inode & mtimeMs stay identical).
    for (let i = 0; i < 5; i += 1) {
      store.atomic(() => {
        expect(store.triggers.sourceOf('t1')).toBe('workbench')
        expect(store.threads.active()).toEqual([])
      })
    }
    const afterReads = statSync(path)
    expect(afterReads.ino).toBe(afterFirst.ino)
    expect(afterReads.mtimeMs).toBe(afterFirst.mtimeMs)

    // Reload verifies durability.
    const reloaded = new JsonRepositories(path)
    expect(reloaded.loadError).toBeUndefined()
    expect(reloaded.triggers.get('t1')?.id).toBe('t1')
  })

  it('rolls back all touched maps on throw and handles nested atomic() dirty tracking cleanly', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'sa-1164-rollback-')), 'superagent', 'state.json')
    const store = new JsonRepositories(path)
    const at = '2026-12-07T09:00:00.000Z'

    store.atomic(() => {
      store.triggers.save(wbTrigger('base', 'th-base', at))
    })
    const baselineBytes = readFileSync(path, 'utf8')
    const baselineStat = statSync(path)

    // Direct throw rolls back every touched map and skips persist.
    expect(() => store.atomic(() => {
      store.triggers.save(wbTrigger('bad', 'th-bad', at))
      store.messages.save({
        message: { id: 'm-bad', channel: { source: 'workbench', thread: 'th-bad', address: {} }, text: 'x', kind: 'notice' },
        status: 'pending',
        queuedAt: at,
      })
      throw new Error('rollback-all')
    })).toThrow('rollback-all')
    expect(store.triggers.get('bad')).toBeUndefined()
    expect(store.messages.has('m-bad')).toBe(false)
    expect(readFileSync(path, 'utf8')).toBe(baselineBytes)
    expect(statSync(path).ino).toBe(baselineStat.ino)

    // Nested atomic: outer makes NO writes, inner mutates then throws, outer catches -> zero disk writes.
    store.atomic(() => {
      try {
        store.atomic(() => {
          store.triggers.save(wbTrigger('inner-only', 'th-in', at))
          throw new Error('inner-abort')
        })
      } catch { /* swallowed */ }
    })
    expect(store.triggers.get('inner-only')).toBeUndefined()
    expect(statSync(path).ino).toBe(baselineStat.ino)
    expect(statSync(path).mtimeMs).toBe(baselineStat.mtimeMs)

    // Nested atomic: outer mutates, inner mutates then throws, outer catches -> inner rolled back, outer persisted.
    store.atomic(() => {
      store.triggers.save(wbTrigger('outer-ok', 'th-out', at))
      try {
        store.atomic(() => {
          store.triggers.save(wbTrigger('inner-drop', 'th-drop', at))
          throw new Error('inner-abort-2')
        })
      } catch { /* swallowed */ }
    })
    expect(store.triggers.get('outer-ok')?.id).toBe('outer-ok')
    expect(store.triggers.get('inner-drop')).toBeUndefined()
    const reloaded = new JsonRepositories(path)
    expect(reloaded.triggers.get('outer-ok')?.id).toBe('outer-ok')
    expect(reloaded.triggers.get('inner-drop')).toBeUndefined()
  })

  it('provides zero-clone idsWhere, forEach, sourceOf, and messages.has in newest-first order', () => {
    const store = new JsonRepositories('')
    const at = '2026-12-07T09:00:00.000Z'
    for (let i = 0; i < 50; i += 1) {
      const id = `tkt-${String(i).padStart(2, '0')}`
      const tid = `tr-${i}`
      store.triggers.save(i % 2 === 0 ? wbTrigger(tid, `th-${i}`, at) : a2aTrigger(tid, `task-${i}`, at))
      store.tickets.save({
        id,
        title: `Ticket ${i}`,
        origin: { triggerId: tid, triggerIds: [tid] },
        channels: [],
        inputs: [],
        undelivered: [],
        assignments: [],
        ended: i < 45 ? { at, by: 'executor', outcome: 'completed' } : undefined,
        createdAt: at,
        updatedAt: at,
      })
      if (i % 2 === 0) {
        store.messages.save({
          message: { id: `wb-end:${id}`, channel: { source: 'workbench', thread: `th-${i}`, address: {} }, text: 'done', kind: 'notice', ticketId: id },
          status: 'sent',
          queuedAt: at,
          sentAt: at,
        })
      }
    }

    const ids = countClones(() => store.tickets.idsWhere(t => t.ended === undefined))
    expect(ids.clones).toBe(0)
    expect(ids.result).toEqual(['tkt-49', 'tkt-48', 'tkt-47', 'tkt-46', 'tkt-45'])

    const visited: string[] = []
    const each = countClones(() => {
      store.tickets.forEach(t => { if (t.ended === undefined) visited.push(t.id) })
    })
    expect(each.clones).toBe(0)
    expect(visited).toEqual(['tkt-49', 'tkt-48', 'tkt-47', 'tkt-46', 'tkt-45'])

    const lookup = countClones(() => ({
      wb: store.triggers.sourceOf('tr-0'),
      a2a: store.triggers.sourceOf('tr-1'),
      missing: store.triggers.sourceOf('tr-missing'),
      hasHit: store.messages.has('wb-end:tkt-00'),
      hasMiss: store.messages.has('wb-end:tkt-01'),
    }))
    expect(lookup.clones).toBe(0)
    expect(lookup.result).toEqual({ wb: 'workbench', a2a: 'a2a', missing: undefined, hasHit: true, hasMiss: false })
  })
})

describe('#1164 SuperagentHost steady-state pass() hot-path & parity', () => {
  function seedHostState(home: string, opts: { endedWb: number; endedA2a: number; openA2a: number; nowMs: number }): string {
    const statePath = join(home, 'superagent', 'state.json')
    const settingsPath = join(home, 'superagent', 'settings.json')
    mkdirSync(dirname(statePath), { recursive: true })
    writeFileSync(settingsPath, JSON.stringify({
      ...DEFAULT_SETTINGS,
      team: { canvas: 'team' },
      sources: { workbench: true, a2a: true },
      allowed: { workbench: ['owner'], a2a: ['peer/11111111'] },
    }))
    const store = new JsonRepositories(statePath)
    const recentAt = new Date(opts.nowMs - 30 * 60_000).toISOString()
    const payload = 'p'.repeat(512)
    store.atomic(() => {
      for (let i = 0; i < opts.endedWb; i += 1) {
        const id = `wb-ended-${i}`
        const tid = `trig-wb-${i}`
        const th = `th-wb-${i}`
        store.triggers.save(wbTrigger(tid, th, recentAt))
        store.tickets.save({
          id,
          title: `Ended WB ${i}`,
          origin: { triggerId: tid, triggerIds: [tid] },
          channels: [{ source: 'workbench', thread: th, address: { trigger: tid } }],
          inputs: [{ id: `in-${i}`, kind: 'note', text: payload, at: recentAt }],
          undelivered: [],
          assignments: [{ id: `a-${i}`, state: 'ended', createdAt: recentAt, startedAt: recentAt, endedAt: recentAt, report: { state: 'ready', summary: payload, at: recentAt } }],
          ended: { at: recentAt, by: 'executor', outcome: 'completed' },
          createdAt: recentAt,
          updatedAt: recentAt,
        })
        store.messages.save({
          message: { id: `wb-end:${id}`, channel: { source: 'workbench', thread: th, address: { trigger: tid } }, text: 'done', kind: 'notice', ticketId: id },
          status: 'sent',
          queuedAt: recentAt,
          sentAt: recentAt,
        })
      }
      for (let i = 0; i < opts.endedA2a; i += 1) {
        const id = `a2a-ended-${i}`
        const tid = `trig-a2a-end-${i}`
        const task = `task-ended-${i}`
        store.triggers.save(a2aTrigger(tid, task, recentAt))
        store.tickets.save({
          id,
          title: `Ended A2A ${i}`,
          origin: { triggerId: tid, triggerIds: [tid] },
          channels: [{ source: 'a2a', thread: `ctx-${tid}`, address: { task, caller: 'peer/11111111' } }],
          inputs: [{ id: `ain-${i}`, kind: 'note', text: payload, at: recentAt }],
          undelivered: [],
          assignments: [{ id: `aa-${i}`, state: 'ended', createdAt: recentAt, startedAt: recentAt, endedAt: recentAt, report: { state: 'ready', summary: payload, at: recentAt } }],
          ended: { at: recentAt, by: 'executor', outcome: 'completed' },
          createdAt: recentAt,
          updatedAt: recentAt,
        })
      }
      for (let i = 0; i < opts.openA2a; i += 1) {
        const id = `a2a-open-${i}`
        const tid = `trig-a2a-open-${i}`
        const task = `task-open-${i}`
        store.triggers.save(a2aTrigger(tid, task, recentAt))
        store.tickets.save({
          id,
          title: `Open A2A ${i}`,
          origin: { triggerId: tid, triggerIds: [tid] },
          channels: [{ source: 'a2a', thread: `ctx-${tid}`, address: { task, caller: 'peer/11111111' } }],
          inputs: [{ id: `oin-${i}`, kind: 'note', text: payload, at: recentAt }],
          undelivered: [],
          assignments: [{ id: `oa-${i}`, state: 'running', createdAt: recentAt, startedAt: recentAt }],
          createdAt: recentAt,
          updatedAt: recentAt,
        })
      }
      // Active evaluating thread with deadline in the future — triggers engine.evaluateDue() -> repo.atomic() every pass.
      const evalThread: Thread = {
        key: 'workbench:eval-active',
        ref: { source: 'workbench', id: 'eval-active' },
        createdAt: recentAt,
        subscriptions: [],
        correlated: [],
        pending: [],
        evaluating: {
          evalId: 'eval-1',
          triggerIds: ['trig-wb-0'],
          startedAt: recentAt,
          deadline: new Date(opts.nowMs + 60 * 60_000).toISOString(),
        },
        meta: {},
      }
      store.threads.save(evalThread)
    })
    return statePath
  }

  it('performs zero disk writes and zero history cloning during steady-state pass() even with an active evaluating thread', () => {
    const home = mkdtempSync(join(tmpdir(), 'sa-1164-pass-'))
    const nowMs = Date.parse('2026-12-07T10:00:00.000Z')
    const statePath = seedHostState(home, { endedWb: 180, endedA2a: 40, openA2a: 0, nowMs })

    const host = new SuperagentHost({
      canvasTeam: canvasOf(['session-r', 'session-m']),
      home,
      logger: { info: () => {}, warn: () => {} },
      deliverToSession: () => true,
      interval: () => () => {},
      now: () => new Date(nowMs).toISOString(),
      receiptLedger: () => 'settled',
    })
    const pass = (): void => (host as unknown as { pass(): void }).pass()

    // Warmup pass
    pass()
    const beforeStat = statSync(statePath)

    // 10 steady-state passes with 220 recent ended tickets and 1 active evaluating thread:
    // must perform 0 disk writes and clone only the 1 active evaluating thread (2 clones/pass = 20 total,
    // 0 ended-ticket clones vs >220/pass before #1164; kills M1, M2, M3).
    const measured = countClones(() => {
      for (let i = 0; i < 10; i += 1) pass()
    })
    const afterStat = statSync(statePath)
    expect(afterStat.ino).toBe(beforeStat.ino)
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs)
    expect(measured.clones).toBeLessThanOrEqual(25)
  })

  it('performs zero clones in A2aReceipts.acknowledgeRequests() and ProgressReceipts.tick() when open tickets are already settled/non-A2A', () => {
    const store = new JsonRepositories('')
    const nowMs = Date.parse('2026-12-07T10:00:00.000Z')
    const at = new Date(nowMs - 60_000).toISOString()
    for (let i = 0; i < 25; i += 1) {
      const tid = `open-a2a-trig-${i}`
      const task = `open-task-${i}`
      store.triggers.save(a2aTrigger(tid, task, at))
      store.tickets.save({
        id: `open-a2a-${i}`,
        title: `Open A2A ${i}`,
        origin: { triggerId: tid, triggerIds: [tid] },
        channels: [{ source: 'a2a', thread: `ctx-${tid}`, address: { task, caller: 'peer/11111111' } }],
        inputs: [],
        undelivered: [],
        assignments: [{ id: `a-${i}`, state: 'running', createdAt: at, startedAt: at }],
        createdAt: at,
        updatedAt: at,
      })
    }

    const ackCalls: string[] = []
    const a2a = {
      acknowledge: async (address: Record<string, string>) => { ackCalls.push(address.task ?? ''); return 'sent' as const },
      send: async () => 'sent' as const,
      answered: () => true,
      progress: async () => 'sent' as const,
    }
    const receipts = new A2aReceipts({
      store,
      a2a: a2a as never,
      a2aOn: () => true,
      now: () => new Date(nowMs).toISOString(),
      ledger: () => 'acknowledged',
      logger: { info: () => {}, warn: () => {} },
    })

    // All 25 open A2A tickets are already acknowledged in ledger -> 0 clones (kills M4).
    const ackRun = countClones(() => receipts.acknowledgeRequests())
    expect(ackRun.clones).toBe(0)
    expect(ackCalls).toEqual([])

    // ProgressReceipts with all open tasks already answered -> 0 clones.
    const progress = new ProgressReceipts({
      store,
      a2a: a2a as never,
      on: () => true,
      nowMs: () => nowMs,
      seatOf: () => undefined,
      queueAhead: () => undefined,
      answered: () => true,
      load: () => ({}),
      save: () => {},
      logger: { info: () => {}, warn: () => {} },
    })
    const progressRun = countClones(() => progress.tick())
    expect(progressRun.clones).toBe(0)

    // Parity: adding one unacknowledged open A2A ticket still acknowledges it.
    store.triggers.save(a2aTrigger('new-a2a-trig', 'task-brand-new', at))
    store.tickets.save({
      id: 'open-a2a-new',
      title: 'Brand New',
      origin: { triggerId: 'new-a2a-trig', triggerIds: ['new-a2a-trig'] },
      channels: [{ source: 'a2a', thread: 'ctx-new', address: { task: 'task-brand-new', caller: 'peer/11111111' } }],
      inputs: [],
      undelivered: [],
      assignments: [{ id: 'a-new', state: 'running', createdAt: at, startedAt: at }],
      createdAt: at,
      updatedAt: at,
    })
    const receiptsUnacked = new A2aReceipts({
      store,
      a2a: a2a as never,
      a2aOn: () => true,
      now: () => new Date(nowMs).toISOString(),
      ledger: (task) => task === 'task-brand-new' ? 'owed' : 'acknowledged',
      logger: { info: () => {}, warn: () => {} },
    })
    receiptsUnacked.acknowledgeRequests()
    expect(ackCalls).toEqual(['task-brand-new'])
  })

  it('preserves workbench end-receipt notice parity on pass()', () => {
    const home = mkdtempSync(join(tmpdir(), 'sa-1164-parity-'))
    const nowMs = Date.parse('2026-12-07T10:00:00.000Z')
    const statePath = seedHostState(home, { endedWb: 10, endedA2a: 0, openA2a: 0, nowMs })

    // Add 1 ended member workbench ticket WITHOUT wb-end notice (past grace): pass() must still queue and persist wb-end.
    const store = new JsonRepositories(statePath)
    const pastGrace = new Date(nowMs - 5 * 60_000).toISOString()
    store.atomic(() => {
      store.triggers.save({
        ...wbTrigger('trig-need-notice', 'th-need-notice', pastGrace),
        actor: { source: 'workbench', id: memberActor('session-m') },
        human: false,
      })
      store.tickets.save({
        id: 'wb-need-notice',
        title: 'Needs Workbench End Notice',
        origin: { triggerId: 'trig-need-notice', triggerIds: ['trig-need-notice'] },
        channels: [{ source: 'workbench', thread: 'th-need-notice', address: { trigger: 'trig-need-notice' } }],
        inputs: [],
        undelivered: [],
        assignments: [{ id: 'a-nn', state: 'ended', createdAt: pastGrace, startedAt: pastGrace, endedAt: pastGrace, report: { state: 'ready', summary: 'all done', at: pastGrace } }],
        ended: { at: pastGrace, by: 'executor', outcome: 'completed' },
        createdAt: pastGrace,
        updatedAt: pastGrace,
      })
    })

    const host = new SuperagentHost({
      canvasTeam: canvasOf(['session-r', 'session-m']),
      home,
      logger: { info: () => {}, warn: () => {} },
      deliverToSession: () => true,
      interval: () => () => {},
      now: () => new Date(nowMs).toISOString(),
    })
    ;(host as unknown as { pass(): void }).pass()

    const reloaded = new JsonRepositories(statePath)
    expect(reloaded.messages.has('wb-end:wb-need-notice')).toBe(true)
  })
})
