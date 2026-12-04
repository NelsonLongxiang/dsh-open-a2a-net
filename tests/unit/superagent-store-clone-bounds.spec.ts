// @vitest-environment node
/**
 * #990: JsonRepositories hot-path clone bounds & searchTeam non-quadratic reads.
 *
 * Ensures filtering happens before `structuredClone` so long-lived teams with large ended-ticket / sent-outbox histories
 * do not amplify V8 heap churn on every `pass()` tick, tool summary, or team search while preserving clone isolation.
 */
import { describe, expect, it } from 'vitest'
import { JsonRepositories } from '../../src/superagent/host/store.ts'
import { searchTeam } from '../../src/superagent/host/search.ts'
import type { Ticket } from '../../src/superagent/upstream/dsh-superagent/src/core/index.ts'

function seedLargeStore(historyCount: number, openCount: number): JsonRepositories {
  const store = new JsonRepositories('')
  const payload = 'x'.repeat(2048)
  const now = Date.now()
  for (let i = 0; i < historyCount; i += 1) {
    const id = `tkt-${String(i).padStart(4, '0')}`
    const tid = `trig-${String(i).padStart(4, '0')}`
    const thId = `th-${String(i).padStart(4, '0')}`
    const thKey = `workbench:${thId}`
    const at = new Date(now - (historyCount - i + 10) * 60_000).toISOString()
    store.triggers.save({
      id: tid,
      source: 'workbench',
      threads: [{ source: 'workbench', id: thId }],
      actor: { source: 'workbench', id: 'owner' },
      human: true,
      at,
      text: `historical request ${i} ${payload}`,
      meta: {},
    })
    store.threads.save({ key: thKey, ref: { source: 'workbench', id: thId }, pending: [], createdAt: at, lastAt: at })
    store.tickets.save({
      id,
      title: `Historical ticket ${i}`,
      origin: { triggerId: tid, triggerIds: [tid] },
      channels: [{ source: 'workbench', thread: thId, address: {} }],
      inputs: [{ id: `in-${i}`, kind: 'note', text: payload, at }],
      undelivered: [],
      assignments: [{ id: `a-${i}`, state: 'ended', createdAt: at, startedAt: at, endedAt: at, report: { state: 'ready', summary: payload, at } }],
      ended: { at, by: 'executor', outcome: 'completed' },
      createdAt: at,
      updatedAt: at,
    })
    store.messages.save({
      message: { id: `m-${i}`, channel: { source: 'workbench', thread: thId, address: {} }, text: payload, kind: 'reply', ticketId: id },
      status: 'sent',
      queuedAt: at,
      sentAt: at,
    })
  }
  for (let i = 0; i < openCount; i += 1) {
    const id = `open-${i}`
    const tid = `otrig-${i}`
    const at = new Date(now + i * 1000).toISOString()
    store.tickets.save({
      id,
      title: `Open ticket ${i}`,
      origin: { triggerId: tid, triggerIds: [tid] },
      channels: [{ source: 'workbench', thread: `oth-${i}`, address: {} }],
      inputs: [{ id: `oin-${i}`, kind: 'note', text: 'active', at }],
      undelivered: [],
      assignments: [{ id: `oa-${i}`, state: 'running', createdAt: at, startedAt: at }],
      createdAt: at,
      updatedAt: at,
    })
    store.messages.save({
      message: { id: `pm-${i}`, channel: { source: 'a2a', thread: `oth-${i}`, address: { task: `task-${i}` } }, text: 'pending', kind: 'reply', ticketId: id },
      status: 'pending',
      queuedAt: at,
    })
  }
  return store
}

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

describe('#990 JsonRepositories bounded clone reads & searchTeam', () => {
  it('filters before cloning in open(), active(), where(), recent(), pending(), and zero-clone helpers', () => {
    const store = seedLargeStore(400, 5)

    const open = countClones(() => store.tickets.open())
    expect(open.result.map(t => t.id)).toEqual(['open-4', 'open-3', 'open-2', 'open-1', 'open-0'])
    expect(open.clones).toBe(5)

    const activeTickets = countClones(() => store.tickets.active())
    expect(activeTickets.result.map(t => t.id)).toEqual(['open-4', 'open-3', 'open-2', 'open-1', 'open-0'])
    expect(activeTickets.clones).toBe(5)

    const activeThreads = countClones(() => store.threads.active())
    expect(activeThreads.result).toEqual([])
    expect(activeThreads.clones).toBe(0)

    const pending = countClones(() => store.messages.pending())
    expect(pending.result.map(m => m.message.id)).toEqual(['pm-0', 'pm-1', 'pm-2', 'pm-3', 'pm-4'])
    expect(pending.clones).toBe(5)

    const recent = countClones(() => store.tickets.recent(10))
    expect(recent.result).toHaveLength(10)
    expect(recent.result.map(t => t.id)).toEqual(store.tickets.list().slice(0, 10).map(t => t.id))
    expect(recent.clones).toBe(10)
    expect(store.tickets.recent(0)).toEqual([])

    const newestId = countClones(() => store.tickets.findNewestId(t => t.channels.some(c => c.thread === 'th-0042')))
    expect(newestId.result).toBe('tkt-0042')
    expect(newestId.clones).toBe(0)

    const hasSent = countClones(() => store.messages.some(m => m.status === 'sent' && m.message.ticketId === 'tkt-0042'))
    expect(hasSent.result).toBe(true)
    expect(hasSent.clones).toBe(0)
  })

  it('preserves clone isolation when callers mutate returned rows', () => {
    const store = seedLargeStore(5, 1)
    const [open] = store.tickets.open()
    ;(open as Ticket).title = 'mutated'
    expect(store.tickets.get('open-0')?.title).toBe('Open ticket 0')

    const [recent] = store.tickets.recent(1)
    ;(recent as Ticket).title = 'mutated-recent'
    expect(store.tickets.get('open-0')?.title).toBe('Open ticket 0')

    const [pending] = store.messages.pending()
    pending!.status = 'dropped'
    expect(store.messages.get('pm-0')?.status).toBe('pending')
  })

  it('avoids quadratic ticket cloning in searchTeam while returning newest matches and linked ticket ids', () => {
    const store = seedLargeStore(400, 5)
    // Add one thread-only match (title does not contain the query; trigger text does) to verify thread search & linked ticket lookup.
    const specialAt = new Date().toISOString()
    store.triggers.save({
      id: 'trig-special',
      source: 'workbench',
      threads: [{ source: 'workbench', id: 'th-special' }],
      actor: { source: 'workbench', id: 'owner' },
      human: true,
      at: specialAt,
      text: 'unique-needle-for-thread-lookup',
      meta: {},
    })
    store.threads.save({ key: 'workbench:th-special', ref: { source: 'workbench', id: 'th-special' }, pending: ['trig-special'], createdAt: specialAt, lastAt: specialAt })
    store.tickets.save({
      id: 'tkt-special-old',
      title: 'Unrelated older title',
      origin: { triggerId: 'trig-special', triggerIds: ['trig-special'] },
      channels: [{ source: 'workbench', thread: 'th-special', address: {} }],
      inputs: [],
      undelivered: [],
      assignments: [],
      createdAt: specialAt,
      updatedAt: specialAt,
    })
    store.tickets.save({
      id: 'tkt-special-new',
      title: 'Unrelated newer title',
      origin: { triggerId: 'trig-special', triggerIds: ['trig-special'] },
      channels: [{ source: 'workbench', thread: 'th-special', address: {} }],
      inputs: [],
      undelivered: [],
      assignments: [],
      createdAt: specialAt,
      updatedAt: specialAt,
    })

    // Query matching >30 tickets: must short-circuit at 30 ticket clones and skip full thread cloning.
    const broad = countClones(() => searchTeam(store, 'th-'))
    expect(broad.result).toMatchObject({ ok: true })
    expect((broad.result.results as unknown[]).length).toBe(30)
    expect(broad.clones).toBeLessThanOrEqual(30)

    // Query matching only a thread trigger: must link the newest ticket id without calling tickets.list() per thread.
    const threadHit = countClones(() => searchTeam(store, 'unique-needle-for-thread-lookup'))
    expect(threadHit.result).toMatchObject({
      ok: true,
      results: [expect.objectContaining({ kind: 'request', id: 'th-special', ticket: 'tkt-special-new' })],
    })
    // Clones only threads + trigger lookups (no O(threads * tickets) amplification).
    expect(threadHit.clones).toBeLessThan(450)
  })
})
