// @vitest-environment node
/**
 * #1164 slice 1: the store and pass() meter. It counts and times; the store writes the same bytes at the same moments as
 * before, and nothing the host does depends on the counts.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it } from 'vitest'
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { JsonRepositories } from '../../src/superagent/host/store.ts'
import { SLOW_PASS_LOG_GAP_MS, SLOW_PASS_MS, StoreMeter, WRITE_SOURCES_MAX } from '../../src/superagent/host/store-meter.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { STATE_SECTIONS } from '../../src/superagent/host/state-query.ts'
import type { Thread, Ticket } from '../../src/superagent/upstream/dsh-superagent/src/core/index.ts'

const AT = '2026-12-07T10:00:00.000Z'
const ticket = (id: string, title = 'secret title'): Ticket => ({
  id, title, origin: { triggerId: 't', triggerIds: ['t'] }, channels: [], inputs: [], undelivered: [], assignments: [], createdAt: AT, updatedAt: AT,
}) as unknown as Ticket
const thread = (key: string): Thread => ({ key, ref: { source: 'a2a', id: key }, createdAt: AT, subscriptions: [], correlated: [], pending: [], meta: {} }) as unknown as Thread
const open = (): { store: JsonRepositories; path: string } => {
  const path = join(mkdtempSync(join(tmpdir(), 'sa-1164-meter-')), 'state.json')
  return { store: new JsonRepositories(path), path }
}

describe('#1164 store meter', () => {
  it('counts a write with its size, tables and caller, and no write for a unit that changed nothing', () => {
    const { store, path } = open()
    function fileTwoRows(): void { store.atomic(() => { store.tickets.save(ticket('a')); store.threads.save(thread('k')) }) }
    fileTwoRows()
    const first = store.meter.reading()
    expect(first.writes.count).toBe(1)
    expect(first.writes.lastBytes).toBe(statSync(path).size)
    expect(first.writes.bytes).toBe(first.writes.lastBytes)
    expect(first.writeSources).toHaveLength(1)
    expect(first.writeSources[0]).toMatchObject({ tables: 'threads+tickets', count: 1 })
    expect(first.writeSources[0]!.source.startsWith('fileTwoRows')).toBe(true)
    // Names only: the reading is meant to be pasted into an issue.
    const text = JSON.stringify(first)
    expect(text).not.toContain('secret title')
    expect(text).not.toContain(path)
    expect(text).not.toContain('.ts:')
    store.atomic(() => { store.tickets.get('a') })
    expect(store.meter.reading().writes.count).toBe(1)
  })

  it('writes the same document it always did', () => {
    const { store, path } = open()
    store.atomic(() => store.tickets.save(ticket('a')))
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ v: 1, triggers: [], dispositions: [], threads: [], tickets: [ticket('a')], decisions: [], outbox: [] })
  })

  it('counts a save that stored what was already there, and still writes it', () => {
    const { store, path } = open()
    store.atomic(() => store.tickets.save(ticket('a')))
    expect(store.meter.reading().saves).toMatchObject({ count: 1, unchanged: 0 })
    const before = statSync(path).ino
    store.atomic(() => store.tickets.save(ticket('a')))
    const same = store.meter.reading()
    expect(same.saves).toMatchObject({ count: 2, unchanged: 1 })
    expect(same.saves.unchangedByTable.tickets).toBe(1)
    expect(same.writes.count).toBe(2)
    expect(statSync(path).ino).not.toBe(before)
    store.atomic(() => store.tickets.save(ticket('a', 'changed')))
    expect(store.meter.reading().saves).toMatchObject({ count: 3, unchanged: 1 })
  })

  it('leaves a rolled-back inner unit out of the tables of the write', () => {
    const { store } = open()
    store.atomic(() => {
      store.tickets.save(ticket('a'))
      expect(() => store.atomic(() => { store.threads.save(thread('k')); throw Error('no') })).toThrow('no')
    })
    expect(store.meter.reading().writeSources.map(row => row.tables)).toEqual(['tickets'])
    expect(store.threads.get('k')).toBeUndefined()
  })

  it('names for each write only the tables its own unit changed', () => {
    const { store } = open()
    store.atomic(() => store.tickets.save(ticket('a')))
    store.atomic(() => store.threads.save(thread('k')))
    expect(store.meter.reading().writeSources.map(row => row.tables).sort()).toEqual(['threads', 'tickets'])
  })

  it('counts a failed write apart, not as a write, and still rolls the unit back', () => {
    const { store, path } = open()
    // A directory where the document goes: the rename onto it fails.
    mkdirSync(path)
    expect(() => store.atomic(() => store.tickets.save(ticket('a')))).toThrow()
    expect(store.meter.reading().writes).toMatchObject({ failed: 1, count: 0, bytes: 0 })
    expect(store.meter.reading().writeSources).toEqual([])
    expect(store.tickets.get('a')).toBeUndefined()
  })

  it('counts every clone, and a whole-table list apart', () => {
    const { store } = open()
    store.atomic(() => { store.tickets.save(ticket('a')); store.tickets.save(ticket('b')) })
    const before = store.meter.reading()
    store.tickets.get('a')
    store.tickets.get('missing')
    expect(store.meter.reading().clones.count - before.clones.count).toBe(1)
    expect(store.tickets.list().map(row => row.id)).toEqual(['b', 'a'])
    const after = store.meter.reading()
    expect(after.clones.count - before.clones.count).toBe(3)
    expect(after.fullClones).toMatchObject({ count: 1, rows: 2 })
  })

  it('keeps a bounded number of write sources', () => {
    const meter = new StoreMeter()
    for (let i = 0; i < WRITE_SOURCES_MAX + 5; i += 1) meter.wrote(`f${String(i)}`, 8, { serializeMs: 1, writeMs: 1, bytes: 10 })
    const rows = meter.reading().writeSources
    expect(rows).toHaveLength(WRITE_SOURCES_MAX + 1)
    expect(rows.find(row => row.source === '(other)')).toMatchObject({ count: 5, bytes: 50 })
  })

  it('logs a slow pass once per gap, counts the ones in between, and counts a nested pass apart', () => {
    let clock = 0
    const meter = new StoreMeter(() => clock)
    const lines: string[] = []
    const run = (ms: number, inside?: () => void): void => meter.timePass(() => { inside?.(); clock += ms }, line => lines.push(line))
    run(SLOW_PASS_MS - 1)
    expect(lines).toEqual([])
    run(SLOW_PASS_MS, () => { meter.wrote('f', 8, { serializeMs: 3, writeMs: 4, bytes: 10 }) })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('slow pass 200 ms')
    expect(lines[0]).toContain('1 store writes 7 ms 10 bytes')
    run(SLOW_PASS_MS)
    expect(lines).toHaveLength(1)
    clock += SLOW_PASS_LOG_GAP_MS
    run(SLOW_PASS_MS, () => { run(0) })
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain('1 other slow passes')
    expect(meter.reading().passes).toMatchObject({ count: 4, nested: 1, slow: 3, maxMs: SLOW_PASS_MS })
  })

  it('times a pass that throws, and lets the throw through', () => {
    const meter = new StoreMeter()
    expect(() => meter.timePass(() => { throw Error('boom') }, () => {})).toThrow('boom')
    meter.timePass(() => {}, () => {})
    expect(meter.reading().passes).toMatchObject({ count: 2, nested: 0 })
  })

  it('is readable from the team state as its own section, not as a health problem', () => {
    const host = new SuperagentHost({
      canvasTeam: (name: string) => name === 'team' ? { local: [], remote: [] } : undefined,
      home: mkdtempSync(join(tmpdir(), 'sa-1164-meter-host-')),
      logger: { info: () => {}, warn: () => {} },
      deliverToSession: () => true,
      interval: () => () => {},
    })
    ;(host as unknown as { pass(): void }).pass()
    const picked = host.state({ only: ['storeMeter'] }) as { storeMeter: { passes: { count: number } } }
    expect(Object.keys(picked)).toEqual(['storeMeter'])
    expect(picked.storeMeter.passes.count).toBeGreaterThan(0)
    expect(STATE_SECTIONS).toContain('storeMeter')
    // Only when named: the full state and the other sections are as before.
    expect(host.state()).not.toHaveProperty('storeMeter')
    expect(host.state({ only: ['health'] })).not.toHaveProperty('storeMeter')
  })
})
