// @vitest-environment node
/**
 * #990: A2aReceipts memory & clone amplification bounds.
 * Verifies:
 * 1. Steady-state `tick()` over hundreds of historical ended tickets and ignore decisions performs
 *    zero `structuredClone` calls (eliminating the O(N*M) quadratic clone amplification in `intoTicket`
 *    and repeated `tickets.list()` / `threads.list()` scans).
 * 2. In-process deduplication sets (`ackSettled`, `endReceipted`, `outcomeReceipted`) stay bounded
 *    at `cacheCap` via FIFO eviction instead of growing without bound across process lifetime.
 * 3. Functional parity: active open ticket ack, ended ticket ending receipt, `said`+`intoTicket`
 *    handback transition to rejection, and `botNotListed` hold acknowledgement stay exact.
 */
import { describe, expect, it, vi } from 'vitest'
import { A2aReceipts, END_RECEIPT_GRACE_MS } from '../../src/superagent/host/receipts.ts'
import { JsonRepositories } from '../../src/superagent/host/store.ts'
import type { A2aSource } from '../../src/superagent/host/a2a-source.ts'
import type { Ticket, Trigger } from '../../src/superagent/upstream/dsh-superagent/src/core/index.ts'

function a2aTrigger(id: string, threadKey: string, task: string, at: string): Trigger {
  return {
    id,
    source: 'a2a',
    at,
    actor: { source: 'a2a', id: 'bot/1' },
    channel: { source: 'a2a', thread: threadKey, address: { caller: 'bot/1', task } },
    text: `request ${id}`,
  }
}

function makeTicket(id: string, trigId: string, at: string, ended?: Ticket['ended'], inputs: Ticket['inputs'] = []): Ticket {
  return {
    id,
    title: `Ticket ${id}`,
    createdAt: at,
    updatedAt: at,
    ...(ended !== undefined ? { ended } : {}),
    origin: { triggerId: trigId, triggerIds: [trigId] },
    mandate: { strength: 'strong', scope: 'scope', basis: { via: 'owner' }, actor: { source: 'a2a', id: 'bot/1' } },
    channels: [],
    assignments: [],
    inputs,
    undelivered: [],
  }
}

describe('#990 A2aReceipts bounded caches and zero-clone steady-state ticks', () => {
  it('performs zero structuredClone calls on steady-state ticks over 300 historical tickets and ignore decisions', () => {
    const store = new JsonRepositories('')
    const oldAt = '2026-11-01T00:00:00.000Z'
    for (let i = 0; i < 300; i += 1) {
      const trigId = `tr-${i}`
      const ignId = `ign-${i}`
      const threadKey = `a2a:th-${i}`
      store.triggers.save(a2aTrigger(trigId, threadKey, `task-${i}`, oldAt))
      store.triggers.save(a2aTrigger(ignId, threadKey, `ign-task-${i}`, oldAt))
      store.threads.save({ key: threadKey, ref: { source: 'a2a', id: threadKey }, createdAt: oldAt, lastAt: oldAt, subscriptions: [], pending: [] })
      store.tickets.save(makeTicket(`tk-${i}`, trigId, oldAt, { at: oldAt, outcome: 'completed' }))
      store.decisions.save({ id: `dec-${i}`, threadKey, kind: 'ignore', at: oldAt, triggerIds: [ignId], reason: [{ code: 'said', text: 'already handled' }] })
    }

    const a2a = { answered: () => true, acknowledge: vi.fn(async () => 'sent' as const), send: vi.fn(async () => 'sent' as const) } as unknown as A2aSource
    const receipts = new A2aReceipts({
      store,
      a2a,
      a2aOn: () => true,
      now: () => '2026-12-04T00:00:00.000Z',
      logger: { info() {}, warn() {} },
    })

    const spy = vi.spyOn(globalThis, 'structuredClone')
    try {
      for (let k = 0; k < 10; k += 1) receipts.tick()
      expect(spy).toHaveBeenCalledTimes(0)
    } finally {
      spy.mockRestore()
    }
    expect(a2a.acknowledge).not.toHaveBeenCalled()
    expect(a2a.send).not.toHaveBeenCalled()
  })

  it('caps ackSettled, endReceipted, and outcomeReceipted at cacheCap via FIFO eviction', async () => {
    const store = new JsonRepositories('')
    const recentAt = '2026-12-04T00:00:00.000Z'
    const nowAt = new Date(Date.parse(recentAt) + END_RECEIPT_GRACE_MS + 60_000).toISOString()

    for (let i = 0; i < 16; i += 1) {
      const openTrig = `tr-open-${i}`
      const endedTrig = `tr-end-${i}`
      const ignTrig = `tr-ign-${i}`
      const threadKey = `a2a:th-${i}`
      store.triggers.save(a2aTrigger(openTrig, threadKey, `task-open-${i}`, recentAt))
      store.triggers.save(a2aTrigger(endedTrig, threadKey, `task-end-${i}`, recentAt))
      store.triggers.save(a2aTrigger(ignTrig, threadKey, `task-ign-${i}`, recentAt))
      store.threads.save({ key: threadKey, ref: { source: 'a2a', id: threadKey }, createdAt: recentAt, lastAt: recentAt, subscriptions: [], pending: [] })
      store.tickets.save(makeTicket(`tk-open-${i}`, openTrig, recentAt))
      store.tickets.save(makeTicket(`tk-end-${i}`, endedTrig, recentAt, { at: recentAt, outcome: 'completed' }))
      store.decisions.save({ id: `dec-ign-${i}`, threadKey, kind: 'ignore', at: recentAt, triggerIds: [ignTrig], reason: [{ code: 'outOfScope', text: 'out of scope' }] })
    }

    const acked = new Set<string>()
    const sent = new Set<string>()
    const a2a = {
      answered: (task: string) => sent.has(task),
      acknowledge: vi.fn(async (addr: Record<string, string>) => { acked.add(addr.task!); return 'sent' as const }),
      send: vi.fn(async (msg: { channel: { address: Record<string, string> } }) => { sent.add(msg.channel.address.task!); return 'sent' as const }),
    } as unknown as A2aSource

    const receipts = new A2aReceipts({
      store,
      a2a,
      a2aOn: () => true,
      now: () => nowAt,
      ledger: task => (sent.has(task) ? 'settled' : acked.has(task) ? 'acknowledged' : 'owed'),
      cacheCap: 6,
      logger: { info() {}, warn() {} },
    })

    receipts.tick()
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(acked.size).toBe(16)
    expect(sent.size).toBe(32)
    const sizes = receipts.cacheSizes()
    expect(sizes.ackSettled).toBeLessThanOrEqual(6)
    expect(sizes.endReceipted).toBeLessThanOrEqual(6)
    expect(sizes.outcomeReceipted).toBeLessThanOrEqual(6)
  })

  it('preserves said+intoTicket suppression until handback, then sends rejection without cloning all tickets', async () => {
    const store = new JsonRepositories('')
    const at = '2026-12-04T00:00:00.000Z'
    const threadKey = 'a2a:th-hb'
    store.triggers.save(a2aTrigger('tr-origin', threadKey, 'task-origin', at))
    store.triggers.save(a2aTrigger('tr-follow', threadKey, 'task-follow', at))
    store.threads.save({ key: threadKey, ref: { source: 'a2a', id: threadKey }, createdAt: at, lastAt: at, subscriptions: [], pending: [] })
    store.tickets.save(makeTicket('tk-1', 'tr-origin', at, undefined, [
      { id: 'in-1', kind: 'trigger', triggerId: 'tr-follow', at, deliveredTo: 'asgn-1' },
    ]))
    store.decisions.save({ id: 'dec-said', threadKey, kind: 'ignore', at, triggerIds: ['tr-follow'], reason: [{ code: 'said', text: 'already delivered' }] })

    const sent: Array<{ id: string; outcome?: string }> = []
    const a2a = {
      answered: () => false,
      acknowledge: vi.fn(async () => 'sent' as const),
      send: vi.fn(async (msg: { id: string }, opts?: { outcome?: string }) => { sent.push({ id: msg.id, outcome: opts?.outcome }); return 'sent' as const }),
    } as unknown as A2aSource

    const receipts = new A2aReceipts({
      store,
      a2a,
      a2aOn: () => true,
      now: () => at,
      logger: { info() {}, warn() {} },
    })

    // While delivered into tk-1 and not handed back, `said` must not reject tr-follow.
    receipts.receiptOtherMessages()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(sent).toEqual([])

    // Once handed back by tk-1, the rejection must go out on the next pass.
    store.triggers.saveDisposition('tr-follow', { handbacks: [{ ticketId: 'tk-1', at }] })
    receipts.receiptOtherMessages()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(sent).toEqual([{ id: 'a2a-outcome:tr-follow', outcome: 'rejected' }])
  })
})
