// @vitest-environment node
/**
 * #1169 follow-up (review 7481273555): pin the two behaviours whose mutants survived the #1164 hot-path spec —
 * a prune that removes only outbox rows is persisted (and rolled back with its unit of work), and a workbench
 * end-notice waits out END_RECEIPT_GRACE_MS for a completed ticket but goes at once for a stopped one.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { JsonRepositories } from '../../src/superagent/host/store.ts'
import { SuperagentHost, END_RECEIPT_GRACE_MS } from '../../src/superagent/host/index.ts'
import { DEFAULT_SETTINGS, memberActor } from '../../src/superagent/host/policy.ts'
import type { Trigger } from '../../src/superagent/upstream/dsh-superagent/src/core/index.ts'

vi.setConfig({ testTimeout: 25_000 })

const EMPTY_PLAN = { tickets: [], triggers: [], decisions: [], outbox: [] }
const notice = (id: string, at: string) => ({ message: { id, channel: { source: 'workbench' as const, thread: 'th', address: {} }, text: 'x', kind: 'notice' as const }, status: 'sent' as const, queuedAt: at, sentAt: at })

describe('#1169 follow-up: prune of outbox rows alone', () => {
  it('is written to disk: a reopened store no longer has the pruned outbox row', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'sa-1169-prune-')), 'state.json')
    const store = new JsonRepositories(path)
    const at = '2026-12-07T10:00:00.000Z'
    store.atomic(() => { store.messages.save(notice('m-old', at)); store.messages.save(notice('m-keep', at)) })
    expect(new JsonRepositories(path).messages.has('m-old')).toBe(true)
    store.prune({ ...EMPTY_PLAN, outbox: ['m-old'] } as never)
    const reopened = new JsonRepositories(path)
    expect(reopened.messages.has('m-old')).toBe(false)
    expect(reopened.messages.has('m-keep')).toBe(true)
  })
  it('is rolled back in memory with the unit of work it runs in when that unit throws', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'sa-1169-prune-rb-')), 'state.json')
    const store = new JsonRepositories(path)
    store.atomic(() => { store.messages.save(notice('m-old', '2026-12-07T10:00:00.000Z')) })
    expect(() => store.atomic(() => { store.prune({ ...EMPTY_PLAN, outbox: ['m-old'] } as never); throw new Error('later step failed') })).toThrow('later step failed')
    expect(store.messages.has('m-old')).toBe(true)
  })
})

describe('#1169 follow-up: the workbench end-notice grace window', () => {
  const nowMs = Date.parse('2026-12-07T10:00:00.000Z')
  function trigger(id: string, at: string): Trigger {
    return { id, source: 'workbench', threads: [{ source: 'workbench', id: 'th-' + id }], actor: { source: 'workbench', id: memberActor('session-m') }, human: false, addressed: 'direct', at,
      text: 'wb request ' + id, channel: { source: 'workbench', thread: 'th-' + id, address: { trigger: id } }, meta: {} }
  }
  /** One ended member workbench ticket, ended `agoMs` before now with `outcome`; returns whether pass() queued its wb-end notice. */
  function noticeQueued(agoMs: number, outcome: 'completed' | 'stopped'): boolean {
    const home = mkdtempSync(join(tmpdir(), 'sa-1169-grace-'))
    const statePath = join(home, 'superagent', 'state.json')
    mkdirSync(dirname(statePath), { recursive: true })
    writeFileSync(join(home, 'superagent', 'settings.json'), JSON.stringify({ ...DEFAULT_SETTINGS, team: { canvas: 'team' }, sources: { workbench: true }, allowed: { workbench: ['owner'] } }))
    const at = new Date(nowMs - agoMs).toISOString()
    const store = new JsonRepositories(statePath)
    store.atomic(() => {
      store.triggers.save(trigger('trig-g', at))
      store.tickets.save({ id: 'wb-g', title: 'Grace', origin: { triggerId: 'trig-g', triggerIds: ['trig-g'] }, channels: [{ source: 'workbench', thread: 'th-trig-g', address: { trigger: 'trig-g' } }],
        inputs: [], undelivered: [], assignments: [{ id: 'a-g', state: 'ended', createdAt: at, startedAt: at, endedAt: at, report: { state: 'ready', summary: 'done', at } }],
        ended: { at, by: 'executor', outcome }, createdAt: at, updatedAt: at } as never)
    })
    const host = new SuperagentHost({ canvasTeam: (n: string) => n === 'team' ? { local: ['session-r', 'session-m'], remote: [] } : undefined, home,
      logger: { info: () => {}, warn: () => {} }, deliverToSession: () => true, interval: () => () => {}, now: () => new Date(nowMs).toISOString() } as never)
    ;(host as unknown as { pass(): void }).pass()
    return new JsonRepositories(statePath).messages.has('wb-end:wb-g')
  }
  it('a completed ticket inside the grace window gets no notice yet; at the window it does', () => {
    expect(END_RECEIPT_GRACE_MS).toBeGreaterThan(60_000)
    expect(noticeQueued(60_000, 'completed')).toBe(false)
    expect(noticeQueued(END_RECEIPT_GRACE_MS - 1_000, 'completed')).toBe(false)
    expect(noticeQueued(END_RECEIPT_GRACE_MS, 'completed')).toBe(true)
  })
  it('a stopped ticket has no grace window: its notice goes at once', () => {
    expect(noticeQueued(60_000, 'stopped')).toBe(true)
  })
})
