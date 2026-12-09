// @vitest-environment node
/**
 * #1308: the host wiring. The runner's own suite cannot see whether the host ever calls it, whether the timer is installed,
 * whether stop() clears it, or whether the switch is honoured — the review found eight mutations surviving exactly there.
 * These cases build a real host over a seeded state.json and watch the document and the archive.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { STATE_RETENTION_TICK_MS } from '../../src/superagent/host/index.ts'

const DAY = 24 * 60 * 60 * 1000
const T0 = Date.parse('2026-12-09T12:00:00.000Z')
let dirs: string[] = []
afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs = [] })

type Row = Record<string, unknown>
const ended = (id: string, at: string): Row => ({ id, title: id, mandate: {}, channels: [], assignments: [], inputs: [], undelivered: [], createdAt: at, updatedAt: at, origin: { triggerId: id + '-trigger' }, ended: { at, by: 'executor', outcome: 'completed' } })

/** A team directory whose state.json holds one closed ticket from well before the window, and one open ticket. */
function seeded(): { home: string; statePath: string; dir: string } {
  const home = mkdtempSync(join(tmpdir(), 'sa-1308-host-'))
  dirs.push(home)
  const dir = join(home, 'superagent')
  mkdirSync(dir, { recursive: true })
  const statePath = join(dir, 'state.json')
  const oldAt = new Date(T0 - 10 * DAY).toISOString()
  writeFileSync(statePath, JSON.stringify({
    v: 1, triggers: [], dispositions: [], threads: [], decisions: [], outbox: [],
    tickets: [ended('t-old', oldAt), { id: 't-open', title: 'open', mandate: {}, channels: [], assignments: [], inputs: [], undelivered: [], createdAt: oldAt, updatedAt: oldAt, origin: { triggerId: 't-open-trigger' } }],
  }))
  return { home, statePath, dir }
}

/** A host over that directory. `timers` records every installed callback so a case can fire one by hand. */
function build(home: string, options: { keepDays?: number } = {}): { host: SuperagentHost; timers: Array<{ fn: () => void; ms: number; cleared: boolean }>; logs: string[] } {
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = []
  const logs: string[] = []
  const host = new SuperagentHost({
    home, stateDir: join(home, 'superagent'),
    now: () => new Date(T0).toISOString(),
    logger: { info: (...a: unknown[]) => { logs.push(a.join(' ')) }, warn: (...a: unknown[]) => { logs.push(a.join(' ')) }, error: (...a: unknown[]) => { logs.push(a.join(' ')) } },
    deliverToSession: () => true,
    sessionName: (id: string) => id,
    ...(options.keepDays !== undefined ? { stateKeepDays: options.keepDays } : {}),
    interval: (fn: () => void, ms: number) => {
      const row = { fn, ms, cleared: false }
      timers.push(row)
      return () => { row.cleared = true }
    },
  } as never)
  return { host, timers, logs }
}

describe('#1308 the host keeps the team state bounded', () => {
  it('start() archives and removes what is older than the window, and leaves the open ticket', async () => {
    const { home, statePath } = seeded()
    const { host } = build(home, { keepDays: 2 })
    await host.start()
    try {
      const doc = JSON.parse(readFileSync(statePath, 'utf8')) as { tickets: Row[] }
      expect(doc.tickets.map(t => t.id)).toEqual(['t-open'])
      const archive = readdirSync(join(home, 'superagent', 'archive'))
      expect(archive).toHaveLength(1)
      const rows = readFileSync(join(home, 'superagent', 'archive', archive[0]!), 'utf8').trim().split('\n').map(l => JSON.parse(l))
      expect(rows.map(r => r.row.id)).toEqual(['t-old'])
    } finally { await host.stop() }
  })

  it('installs the hourly timer, and a fired tick prunes what the running host holds', async () => {
    const { home, statePath } = seeded()
    const { host, timers } = build(home, { keepDays: 2 })
    await host.start()
    try {
      const retention = timers.filter(t => t.ms === STATE_RETENTION_TICK_MS)
      expect(retention).toHaveLength(1)
      // The earlier assertion was files.length >= 1, which start() already satisfies by creating the archive
      // directory: replacing the callback with a no-op kept the case green. Put a fresh expired ticket into the
      // document the *running host* holds, then fire the tick and require that this exact row leaves the document
      // and lands in the archive. Only a callback that really runs the cut can satisfy it.
      host.store.tickets.save(ended('t-later', new Date(T0 - 9 * DAY).toISOString()) as never)
      expect(host.store.tickets.get('t-later')).toBeDefined()
      retention[0]!.fn()
      expect(host.store.tickets.get('t-later')).toBeUndefined()
      const doc = JSON.parse(readFileSync(statePath, 'utf8')) as { tickets: Row[] }
      expect(doc.tickets.map(t => t.id)).toEqual(['t-open'])
      const archived = readdirSync(join(home, 'superagent', 'archive'))
        .flatMap(f => readFileSync(join(home, 'superagent', 'archive', f), 'utf8').trim().split('\n').map(l => (JSON.parse(l) as { row: { id: string } }).row.id))
      expect(archived.sort()).toEqual(['t-later', 't-old'])
    } finally { await host.stop() }
  })

  it('stop() clears the retention timer', async () => {
    const { home } = seeded()
    const { host, timers } = build(home, { keepDays: 2 })
    await host.start()
    const retention = timers.find(t => t.ms === STATE_RETENTION_TICK_MS)
    expect(retention?.cleared).toBe(false)
    await host.stop()
    expect(retention?.cleared).toBe(true)
  })

  it('a switch of 0 leaves the document exactly as it is', async () => {
    const { home, statePath } = seeded()
    const before = readFileSync(statePath, 'utf8')
    const { host } = build(home, { keepDays: 0 })
    await host.start()
    try {
      expect(readFileSync(statePath, 'utf8')).toBe(before)
      expect(existsSync(join(home, 'superagent', 'archive'))).toBe(false)
    } finally { await host.stop() }
  })

  it('a negative window also switches the cut off instead of running it hourly', async () => {
    const { home, statePath } = seeded()
    const before = readFileSync(statePath, 'utf8')
    const { host, timers, logs } = build(home, { keepDays: -1 })
    await host.start()
    try {
      expect(readFileSync(statePath, 'utf8')).toBe(before)
      expect(existsSync(join(home, 'superagent', 'archive'))).toBe(false)
      const retention = timers.find(t => t.ms === STATE_RETENTION_TICK_MS)
      retention?.fn()
      expect(readFileSync(statePath, 'utf8')).toBe(before)
      expect(logs.filter(l => l.includes('state retention'))).toEqual([])
    } finally { await host.stop() }
  })

  it('an unset switch leaves the document exactly as it is, and logs nothing', async () => {
    const { home, statePath } = seeded()
    const before = readFileSync(statePath, 'utf8')
    const { host, timers, logs } = build(home)
    await host.start()
    try {
      expect(readFileSync(statePath, 'utf8')).toBe(before)
      expect(existsSync(join(home, 'superagent', 'archive'))).toBe(false)
      // The document alone cannot tell "unset" from "<= 0": both leave it untouched. Asserting the log as well is what
      // catches a guard loosened from "undefined or <= 0" to "<= 0" — the cut would then run and be caught by the
      // runner's RangeError, logging a warning once an hour while the document stayed byte-identical.
      timers.find(t => t.ms === STATE_RETENTION_TICK_MS)?.fn()
      expect(readFileSync(statePath, 'utf8')).toBe(before)
      expect(logs.filter(l => l.includes('state retention'))).toEqual([])
    } finally { await host.stop() }
  })
})
