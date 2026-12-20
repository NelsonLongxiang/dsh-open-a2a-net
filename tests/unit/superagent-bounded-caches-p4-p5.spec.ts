/**
 * #990 P4-5 regression suite (P3, the archive cache cap, shipped separately in #1480):
 *  - P4: `SplitBook.prune()` fail-closed reclamation + `SuperagentHost.stateRetentionTick()` wiring
 *  - P5: Bounded LRU caps on `modelResults`, `servedPeerGrants`, `piPins`, `refusalCounts`, and
 *        `MemberSessionResetRunner` (`degradedSessions`, `lastResetAtBySession`)
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it } from 'vitest'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SplitBook } from '../../src/superagent/host/split.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import {
  MemberSessionResetRunner,
  RESET_SESSION_HISTORY_CAP,
} from '../../src/superagent/host/member-session-reset.ts'

describe('#990 P4: SplitBook.prune() and stateRetentionTick() integration', () => {
  it('prunes only dead split records and released dead cleanups, keeping live splits and unreleased cleanups intact', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh990-p4-split-'))
    const path = join(dir, 'split.json')
    const book = new SplitBook(path)

    book.record('p-live', ['p-live-c1', 'p-live-c2'], 'keep parent live', '2026-12-01T00:00:00.000Z')
    book.record('p-child-live', ['p-child-live-c1', 'p-child-live-c2'], 'keep child live', '2026-12-01T00:00:00.000Z')
    book.record('p-dead', ['p-dead-c1', 'p-dead-c2'], 'all gone', '2026-12-01T00:00:00.000Z')
    book.cleanup('p-unrel', 'trig-unrel', ['p-unrel-c1'], ['t-1'], 'failed')
    book.cleanup('p-rel-dead', 'trig-rel-dead', ['p-rel-dead-c1'], ['t-2'], 'failed')
    book.cleanupReleased('trig-rel-dead')

    const pruned = book.prune(new Set(['p-live', 'p-child-live-c2']), () => false, () => false)
    expect(pruned).toEqual({ parentsRemoved: 1, cleanupsRemoved: 1 })
    expect(book.isParent('p-live')).toBe(true)
    expect(book.isParent('p-child-live')).toBe(true)
    expect(book.isParent('p-dead')).toBe(false)
    expect(book.parentOf('p-dead-c1')).toBeUndefined()
    expect(book.cleanupFor('trig-unrel')).toBeDefined()
    expect(book.cleanupFor('trig-rel-dead')).toBeUndefined()
    expect(book.sizes()).toEqual({ parents: 2, cleanups: 1, childOf: 5 })

    // Reload from disk confirms persistence.
    const reloaded = new SplitBook(path)
    expect(reloaded.isParent('p-dead')).toBe(false)
    expect(reloaded.isParent('p-live')).toBe(true)
    expect(reloaded.isParent('p-child-live')).toBe(true)
    expect(reloaded.cleanupFor('trig-unrel')).toBeDefined()
    expect(reloaded.cleanupFor('trig-rel-dead')).toBeUndefined()

    // A released cleanup answers a repeat of its split call (#1008): it stays while its trigger is in the store.
    book.cleanup('p-rel-trig', 'trig-rel-live', ['p-rel-trig-c1'], ['t-3'], 'failed')
    book.cleanupReleased('trig-rel-live')
    const live = new Set(['p-live', 'p-child-live-c2'])
    expect(book.prune(live, id => id === 'trig-rel-live', () => false)).toEqual({ parentsRemoved: 0, cleanupsRemoved: 0 })
    expect(book.cleanupFor('trig-rel-live')).toBeDefined()
    expect(book.prune(live, () => false, () => false)).toEqual({ parentsRemoved: 0, cleanupsRemoved: 1 })
    expect(book.cleanupFor('trig-rel-live')).toBeUndefined()

    expect(new SplitBook(path).cleanupFor('trig-rel-live')).toBeUndefined()
  })

  it('prunes archived split parents during SuperagentHost.stateRetentionTick while keeping live splits', () => {
    const home = mkdtempSync(join(tmpdir(), 'gh990-p4-host-'))
    const stateDir = join(home, 'superagent')
    const host = new SuperagentHost({
      home,
      stateDir,
      stateKeepDays: 2,
      now: () => '2026-12-18T00:00:00.000Z',
      logger: { info: () => undefined, warn: () => undefined },
      deliverToSession: () => true,
      sessionName: (id: string) => id,
      hasTool: () => true,
      interval: () => () => undefined,
      teamRoleInPrompt: true,
      teamRoleResident: () => false,
    } as never)

    const internals = host as unknown as {
      store: { tickets: { save: (t: unknown) => void }; triggers: { save: (t: unknown) => void } }
      splits: SplitBook
      stateRetentionTick: () => void
    }
    const mkTicket = (id: string, endedAt?: string) => ({
      id,
      threadKey: `a2a:${id}`,
      title: id,
      summary: id,
      createdAt: endedAt ?? '2026-12-17T00:00:00.000Z',
      updatedAt: endedAt ?? '2026-12-17T00:00:00.000Z',
      assignments: [],
      inputs: [],
      undelivered: [],
      ...(endedAt !== undefined ? { ended: { at: endedAt, outcome: 'done' } } : {}),
    })

    // Old ended split (older than 2 days -> will be archived and removed from store)
    internals.store.tickets.save(mkTicket('old-parent', '2026-12-10T00:00:00.000Z'))
    internals.store.tickets.save(mkTicket('old-child', '2026-12-10T01:00:00.000Z'))
    internals.splits.record('old-parent', ['old-child'], 'old split', '2026-12-10T00:00:00.000Z')

    // Recent open split (kept in store)
    internals.store.tickets.save(mkTicket('live-parent'))
    internals.store.tickets.save(mkTicket('live-child'))
    internals.splits.record('live-parent', ['live-child'], 'live split', '2026-12-17T12:00:00.000Z')

    // Two released cleanups of failed splits whose tickets retention archives: the journal answers a repeat of the split
    // call while its trigger is still in the store (#1008), so only the one whose trigger left with them goes.
    const mkTrigger = (id: string, at: string) => ({ id, source: 'a2a', threads: [], actor: { source: 'a2a', id: 'peer' }, human: false, at, text: id, meta: {} })
    for (const [name, at] of [['gone', '2026-12-10T00:00:00.000Z'], ['kept', '2026-12-17T00:00:00.000Z']] as const) {
      internals.store.tickets.save(mkTicket(`aborted-${name}-parent`, '2026-12-10T00:00:00.000Z'))
      internals.store.tickets.save(mkTicket(`aborted-${name}-child`, '2026-12-10T00:00:00.000Z'))
      internals.store.triggers.save(mkTrigger(`trigger-${name}`, at))
      internals.splits.cleanup(`aborted-${name}-parent`, `trigger-${name}`, [`aborted-${name}-child`], [], 'failed')
      internals.splits.cleanupReleased(`trigger-${name}`)
    }

    expect(host.inMemoryCacheSizes().splits.parents).toBe(2)
    internals.stateRetentionTick()
    // #1505: a part goes on the run after its parent's (what is sent for the parent after it ends reads it), and the record then.
    expect(internals.splits.isParent('old-parent')).toBe(true)
    internals.stateRetentionTick()
    expect(host.inMemoryCacheSizes().splits.parents).toBe(1)
    expect(internals.splits.isParent('old-parent')).toBe(false)
    expect(internals.splits.isParent('live-parent')).toBe(true)
    expect(internals.splits.cleanupFor('trigger-gone')).toBeUndefined()
    expect(internals.splits.cleanupFor('trigger-kept')).toBeDefined()
  })

  it.each([
    ['state.json is missing (moved aside), retention on', 2],
    ['retention is off', undefined],
  ])('prunes no split record when %s (review of 4192e214, M1)', (_case, stateKeepDays) => {
    const home = mkdtempSync(join(tmpdir(), 'gh990-p4-empty-'))
    const host = new SuperagentHost({
      home,
      stateDir: join(home, 'superagent'),
      ...(stateKeepDays !== undefined ? { stateKeepDays } : {}),
      now: () => '2026-12-18T00:00:00.000Z',
      logger: { info: () => undefined, warn: () => undefined },
      deliverToSession: () => true,
      sessionName: (id: string) => id,
      hasTool: () => true,
      interval: () => () => undefined,
      teamRoleInPrompt: true,
      teamRoleResident: () => false,
    } as never)
    const internals = host as unknown as { splits: SplitBook; stateRetentionTick: () => void }
    internals.splits.record('parent', ['child-1', 'child-2'], 'an open split', '2026-12-17T00:00:00.000Z')
    internals.stateRetentionTick()
    expect(internals.splits.isParent('parent')).toBe(true)
    expect(new SplitBook(join(home, 'superagent', 'split.json')).isParent('parent')).toBe(true)
  })

  it('prunes no split record while the state document cannot be read', () => {
    const home = mkdtempSync(join(tmpdir(), 'gh990-p4-unreadable-'))
    const stateDir = join(home, 'superagent')
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(stateDir, 'state.json'), '{not json')
    const host = new SuperagentHost({
      home,
      stateDir,
      stateKeepDays: 2,
      now: () => '2026-12-18T00:00:00.000Z',
      logger: { info: () => undefined, warn: () => undefined },
      deliverToSession: () => true,
      sessionName: (id: string) => id,
      hasTool: () => true,
      interval: () => () => undefined,
      teamRoleInPrompt: true,
      teamRoleResident: () => false,
    } as never)
    const internals = host as unknown as { store: { loadError?: string }; splits: SplitBook; stateRetentionTick: () => void }
    expect(internals.store.loadError).toBeDefined()
    internals.splits.record('parent', ['child'], 'split', '2026-12-17T00:00:00.000Z')
    internals.stateRetentionTick()
    expect(internals.splits.isParent('parent')).toBe(true)
  })
})

describe('#990 P5: bounded host metadata maps & the MemberSessionResetRunner reset history cap', () => {
  it('trims refusalCounts, modelResults, servedPeerGrants, and piPins in the pass while protecting live sessions, refs and busy seats', () => {
    const home = mkdtempSync(join(tmpdir(), 'gh990-p5-host-'))
    const host = new SuperagentHost({
      home,
      stateDir: join(home, 'superagent'),
      now: () => '2026-12-18T00:00:00.000Z',
      logger: { info: () => undefined, warn: () => undefined },
      deliverToSession: () => true,
      sessionName: (id: string) => id,
      hasTool: () => true,
      interval: () => () => undefined,
      teamRoleInPrompt: true,
      teamRoleResident: () => false,
      canvasTeam: (name: string) => name === 'team' ? { local: ['live-router'], remote: [{ ref: 'live-ref', key: 'k-live' }] } : undefined,
    } as never)

    const internals = host as unknown as {
      settingsValue: { canvas?: string; router?: string; serves?: { members: string[] } }
      modelResults: Map<string, { model: string; at: string; ok: boolean }>
      servedPeerGrants: Map<string, { binding: string; grants: unknown[] }>
      piPins: Map<string, string>
      refusalCounts: Map<string, number>
      executor: { list: () => readonly { member: string }[] }
      trimBoundedSets: () => void
    }

    // 650 different refusal rules: the pass's trim keeps the 512 counted last; a repeat counts as the newest.
    for (let i = 0; i < 650; i += 1) host.noteRefusal(`rule-${String(i)}`)
    host.noteRefusal('rule-0')
    internals.trimBoundedSets()
    expect(host.inMemoryCacheSizes().refusalCounts).toBe(512)
    expect(internals.refusalCounts.get('rule-0')).toBe(2)
    expect(internals.refusalCounts.has('rule-1')).toBe(false)
    expect(internals.refusalCounts.has('rule-138')).toBe(false)
    expect(internals.refusalCounts.get('rule-139')).toBe(1)

    // Populate modelResults, servedPeerGrants, piPins past METADATA_MAP_CAP (1024) + trigger trimBoundedSets.
    // A Pi seat that left the canvas while it still holds work keeps its pin: its stop is delivered under it (#685 F2).
    const list = internals.executor.list.bind(internals.executor)
    internals.executor.list = () => [...list(), { member: 'busy-ref' }]
    internals.settingsValue.canvas = 'team'
    internals.settingsValue.router = 'live-router'
    internals.settingsValue.serves = { members: ['live-served'] }

    internals.modelResults.set('live-router', { model: 'm', at: '2026-12-18T00:00:00.000Z', ok: true })
    internals.servedPeerGrants.set('live-served', { binding: 'b0', grants: [] })
    internals.piPins.set('live-ref', 'k-live')
    internals.piPins.set('busy-ref', 'k-busy')
    for (let i = 0; i < 1_150; i += 1) {
      internals.modelResults.set(`stale-sess-${String(i)}`, { model: 'm', at: '2026-12-18T00:00:00.000Z', ok: true })
      internals.servedPeerGrants.set(`stale-sender-${String(i)}`, { binding: 'b', grants: [] })
      internals.piPins.set(`stale-ref-${String(i)}`, `key-${String(i)}`)
    }
    internals.trimBoundedSets()

    const sizes = host.inMemoryCacheSizes()
    expect(sizes.modelResults).toBeLessThanOrEqual(1_024)
    expect(sizes.servedPeerGrants).toBeLessThanOrEqual(1_024)
    expect(sizes.piPins).toBeLessThanOrEqual(1_024)
    // Active router & served member entries were protected from eviction.
    expect(internals.modelResults.has('live-router')).toBe(true)
    expect(internals.servedPeerGrants.has('live-served')).toBe(true)
    expect(internals.piPins.has('live-ref')).toBe(true)
    expect(internals.piPins.get('busy-ref')).toBe('k-busy')
    expect(internals.piPins.has('stale-ref-0')).toBe(false)
  })

  it('caps the reset history by dropping the oldest resets of sessions this sweep does not list, and leaves the degraded latch alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh990-p5-reset-'))
    const statePath = join(dir, 'member-session-reset.json')

    const lastResetAtBySession: Record<string, number> = {
      // The oldest entry: only being among the sweep's sessions keeps it.
      'active-1': 1_500_000_000_000,
      // Archived sessions keep their cooldown history like any other (review of 4192e214, S1).
      'arch-reset-1': 1_700_000_000_001,
    }
    const degradedSessions: string[] = ['active-degraded', 'arch-deg-1']
    for (let i = 0; i < RESET_SESSION_HISTORY_CAP + 80; i += 1) {
      lastResetAtBySession[`retired-${String(i)}`] = 1_600_000_000_000 + i
      degradedSessions.push(`retired-deg-${String(i)}`)
    }
    const entries = Object.keys(lastResetAtBySession).length
    writeFileSync(statePath, JSON.stringify({
      version: 1,
      degraded: false,
      degradedStage: null,
      degradedReason: null,
      attemptsTotal: 10,
      succeededTotal: 10,
      failedTotal: 0,
      lastAttempt: null,
      degradedSessions,
      lastResetAtBySession,
    }))

    const runner = new MemberSessionResetRunner({
      enabled: () => false,
      execute: () => false,
      logMiB: () => 50,
      maxAgeHours: () => 24,
      statePath,
      service: () => undefined,
      packageVersionPaths: () => [],
      workloads: () => [],
      logSizes: () => new Map(),
      sessionOf: () => undefined,
      archived: id => id.startsWith('arch-'),
      materializing: () => false,
      seatQueues: () => new Map(),
      jobsService: () => undefined,
      castQueueService: () => undefined,
      goalsService: () => undefined,
    })

    // A sweep that lists no session (a canvas briefly missing) drops nothing (review of 4192e214, S3).
    expect(runner.capResetHistory(new Set())).toEqual({ lastResetRemoved: 0 })
    expect(runner.inMemoryCacheSizes().lastResetAtBySession).toBe(entries)

    const capped = runner.capResetHistory(new Set(['active-1', 'active-degraded']))
    expect(capped).toEqual({ lastResetRemoved: entries - RESET_SESSION_HISTORY_CAP })
    expect(runner.inMemoryCacheSizes()).toEqual({ lastResetAtBySession: RESET_SESSION_HISTORY_CAP, degradedSessions: degradedSessions.length })
    expect(runner.lastResetAtOf('active-1')).toBe(1_500_000_000_000)
    expect(runner.lastResetAtOf('arch-reset-1')).toBe(1_700_000_000_001)
    expect(runner.lastResetAtOf('retired-0')).toBeUndefined()
    expect(runner.lastResetAtOf(`retired-${String(entries - RESET_SESSION_HISTORY_CAP - 1)}`)).toBeUndefined()
    expect(runner.lastResetAtOf(`retired-${String(entries - RESET_SESSION_HISTORY_CAP)}`)).toBe(1_600_000_000_000 + entries - RESET_SESSION_HISTORY_CAP)
    expect(runner.isSessionDegraded('active-degraded')).toBe(true)
    expect(runner.isSessionDegraded('arch-deg-1')).toBe(true)
    expect(runner.isSessionDegraded('retired-deg-0')).toBe(true)

    const saved = JSON.parse(readFileSync(statePath, 'utf8')) as { degradedSessions: string[]; lastResetAtBySession: Record<string, number> }
    expect(Object.keys(saved.lastResetAtBySession)).toHaveLength(RESET_SESSION_HISTORY_CAP)
    expect(saved.lastResetAtBySession['active-1']).toBe(1_500_000_000_000)
    expect(saved.degradedSessions).toHaveLength(degradedSessions.length)
    expect(saved.degradedSessions).toContain('arch-deg-1')
  })
})
