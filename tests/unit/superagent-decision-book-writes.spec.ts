// @vitest-environment node
/** Accesses kept on a summary card are written together, not one write each. */
import { mkdtempSync } from '../temp-dirs.ts'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ACCESS_WRITE_MS, DecisionBook } from '../../src/superagent/host/decisions.ts'

afterEach(() => { vi.useRealTimers() })

function book() {
  const path = join(mkdtempSync(join(tmpdir(), 'sa-book-')), 'decisions.json')
  const b = new DecisionBook(path)
  const card = b.propose({ source: 'health', by: 'credential-full:session-m', question: 'q', at: '2026-12-09T00:00:00.000Z', spec: { level: 'P0', options: ['a', 'b'], recommended: 'a' } })
  if (!card.ok) throw new Error(card.error)
  const onDisk = () => (JSON.parse(readFileSync(path, 'utf8')) as Array<{ id: string; accessCount?: number; decided?: unknown }>).find(c => c.id === card.id)!
  const record = (n: number) => { for (let i = 0; i < n; i++) b.recordAccess(card.id, { at: 'now', tool: 'bash', kinds: ['credential-file'], preview: 'p' }, count => `seen ${count}`) }
  return { b, id: card.id, onDisk, record }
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

  it('a host that stops writes what was waiting', async () => {
    const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
    const home = mkdtempSync(join(tmpdir(), 'sa-book-host-'))
    const h = new SuperagentHost({ canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m'], remote: [] } : undefined,
      home, logger: { info: () => {}, warn: () => {} }, deliverToSession: () => true, interval: () => () => {}, presetOf: () => undefined, sessionName: (id: string) => id } as never)
    expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true)).toMatchObject({ ok: true })
    for (let i = 0; i < 10; i++) h.auditCall('session-m', 'member', 'bash', { command: `cat ~/.ssh/id_held_${i}` })
    for (let i = 0; i < 3; i++) h.auditCall('session-m', 'member', 'bash', { command: `cat ~/.ssh/id_after_${i}` })
    await h.stop()
    const cards = JSON.parse(readFileSync(join(home, 'superagent', 'decisions.json'), 'utf8')) as Array<{ by: string; accessCount?: number }>
    expect(cards.find(c => c.by === 'credential-full:session-m')?.accessCount).toBe(3)
  })
})
