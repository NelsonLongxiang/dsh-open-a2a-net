// @vitest-environment node
/** Accesses kept on a summary card are written together, not one write each. */
import { mkdtempSync } from '../temp-dirs.ts'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ACCESS_WRITE_MS, DecisionBook, OPEN_CARDS_MAX } from '../../src/superagent/host/decisions.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'

afterEach(() => { vi.useRealTimers() })

function hostClock() {
  let ms = Date.UTC(2026, 11, 9)
  // The timestamp is part of each audit card's question. Same-tick questions reuse a card.
  return () => new Date(ms++).toISOString()
}

function book() {
  const path = join(mkdtempSync(join(tmpdir(), 'sa-book-')), 'decisions.json')
  const b = new DecisionBook(path)
  const card = b.propose({ source: 'health', by: 'credential-full:session-m', question: 'q', at: '2026-12-09T00:00:00.000Z', spec: { level: 'P0', options: ['a', 'b'], recommended: 'a' } })
  if (!card.ok) throw new Error(card.error)
  const onDisk = () => (JSON.parse(readFileSync(path, 'utf8')) as Array<{ id: string; accessCount?: number; decided?: unknown }>).find(c => c.id === card.id)!
  const record = (n: number) => { for (let i = 0; i < n; i++) b.recordAccess(card.id, { at: 'now', tool: 'bash', kinds: ['credential-file'], preview: 'p' }, count => `seen ${count}`) }
  /** Writes fail while the book's path is a directory with something in it; `restore` puts the book back. */
  const breakDisk = () => {
    renameSync(path, `${path}.aside`)
    mkdirSync(path)
    writeFileSync(join(path, 'in-the-way'), '')
    return () => { rmSync(path, { recursive: true }); renameSync(`${path}.aside`, path) }
  }
  const another = () => b.propose({ source: 'health', by: 'health', question: 'another', at: '2026-12-09T00:00:02.000Z', spec: { level: 'P2', options: ['a', 'b'], recommended: 'a' } })
  return { b, id: card.id, onDisk, record, breakDisk, another }
}

describe('accesses kept on a card', () => {
  it('are on the card at once and on disk together, a moment later', () => {
    vi.useFakeTimers()
    const m = book()
    m.record(5)
    expect(m.b.get(m.id)!.accessCount).toBe(5)
    expect(m.onDisk().accessCount).toBeUndefined()
    vi.advanceTimersByTime(ACCESS_WRITE_MS - 1)
    expect(m.onDisk().accessCount).toBeUndefined()
    vi.advanceTimersByTime(1)
    expect(m.onDisk().accessCount).toBe(5)
    // The next burst waits again.
    m.record(1)
    expect(m.onDisk().accessCount).toBe(5)
    vi.advanceTimersByTime(ACCESS_WRITE_MS)
    expect(m.onDisk().accessCount).toBe(6)
  })

  it('are written at once when asked, and go with any other write', () => {
    vi.useFakeTimers()
    const m = book()
    m.record(2)
    m.b.flush()
    expect(m.onDisk().accessCount).toBe(2)
    m.record(1)
    m.b.decide(m.id, { at: '2026-12-09T00:00:01.000Z', text: 'a' } as never)
    expect(m.onDisk()).toMatchObject({ accessCount: 3 })
    expect(m.onDisk().decided).toBeDefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('are still written after another write failed', () => {
    vi.useFakeTimers()
    const m = book()
    m.record(2)
    const restore = m.breakDisk()
    expect(() => m.another()).toThrow()
    restore()
    vi.advanceTimersByTime(ACCESS_WRITE_MS)
    expect(m.onDisk().accessCount).toBe(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('are tried again after their own write failed, less often each time, and reported once', () => {
    vi.useFakeTimers()
    const m = book()
    const failed = vi.fn()
    m.b.recordAccess(m.id, { at: 'now', tool: 'bash', kinds: [], preview: 'p' }, () => 'seen', failed)
    const restore = m.breakDisk()
    vi.advanceTimersByTime(ACCESS_WRITE_MS)
    vi.advanceTimersByTime(ACCESS_WRITE_MS * 2)
    expect(failed).toHaveBeenCalledTimes(1)
    restore()
    // After the second failure the next try waits four times as long as the first did.
    vi.advanceTimersByTime(ACCESS_WRITE_MS * 4 - 1)
    expect(m.onDisk().accessCount).toBeUndefined()
    vi.advanceTimersByTime(1)
    expect(m.onDisk().accessCount).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a book being closed writes what is waiting and tries nothing after', () => {
    vi.useFakeTimers()
    const m = book()
    m.record(1)
    const restore = m.breakDisk()
    vi.advanceTimersByTime(ACCESS_WRITE_MS)
    restore()
    m.b.close()
    expect(m.onDisk().accessCount).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
    m.record(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a book that is resumed writes again', () => {
    vi.useFakeTimers()
    const m = book()
    m.b.close()
    m.record(1)
    expect(vi.getTimerCount()).toBe(0)
    m.b.resume()
    vi.advanceTimersByTime(ACCESS_WRITE_MS)
    expect(m.onDisk().accessCount).toBe(1)
    m.record(1)
    vi.advanceTimersByTime(ACCESS_WRITE_MS)
    expect(m.onDisk().accessCount).toBe(2)
  })

  it('a host started again after a stop writes accesses again', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sa-book-again-'))
    const h = new SuperagentHost({ canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m'], remote: [] } : undefined,
      home, now: hostClock(), logger: { info: () => {}, warn: () => {} }, deliverToSession: () => true, interval: () => () => {}, presetOf: () => undefined, sessionName: (id: string) => id } as never)
    expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true)).toMatchObject({ ok: true })
    h.start()
    await h.stop()
    h.start()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      for (let i = 0; i < OPEN_CARDS_MAX + 2; i++) h.auditCall('session-m', 'member', 'bash', { command: `cat ~/.ssh/id_held_${i}` })
      const count = () => (JSON.parse(readFileSync(join(home, 'superagent', 'decisions.json'), 'utf8')) as Array<{ by: string; accessCount?: number }>).find(c => c.by === 'credential-full:session-m')?.accessCount
      expect(count()).toBeUndefined()
      vi.advanceTimersByTime(ACCESS_WRITE_MS)
      expect(count()).toBe(2)
    } finally {
      vi.useRealTimers()
      await h.stop()
    }
  })

  it('a host that stops writes what was waiting', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sa-book-host-'))
    const h = new SuperagentHost({ canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m'], remote: [] } : undefined,
      home, now: hostClock(), logger: { info: () => {}, warn: () => {} }, deliverToSession: () => true, interval: () => () => {}, presetOf: () => undefined, sessionName: (id: string) => id } as never)
    expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true)).toMatchObject({ ok: true })
    for (let i = 0; i < OPEN_CARDS_MAX; i++) h.auditCall('session-m', 'member', 'bash', { command: `cat ~/.ssh/id_held_${i}` })
    for (let i = 0; i < 3; i++) h.auditCall('session-m', 'member', 'bash', { command: `cat ~/.ssh/id_after_${i}` })
    await h.stop()
    const cards = JSON.parse(readFileSync(join(home, 'superagent', 'decisions.json'), 'utf8')) as Array<{ by: string; accessCount?: number }>
    expect(cards.find(c => c.by === 'credential-full:session-m')?.accessCount).toBe(3)
  })
})
