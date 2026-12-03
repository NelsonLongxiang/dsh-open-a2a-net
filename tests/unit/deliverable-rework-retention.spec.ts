// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
vi.mock('node:fs', async importOriginal => { const actual = await importOriginal<typeof import('node:fs')>(); return { ...actual, renameSync: vi.fn(actual.renameSync) } })
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync } from '../temp-dirs.ts'
import { NamedDispatch, type NamedDeps } from '../../src/superagent/host/named-dispatch.ts'
import { key } from '../../src/superagent/source-types.ts'
import type { Ticket, Trigger } from '../../src/superagent/upstream/dsh-superagent/src/core/index.ts'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'delivery-lineage-')), path = join(dir, 'seats.json')
  const tickets = new Map<string, Ticket>(), triggers = new Map<string, Trigger>()
  const old = { id: 'original', title: 'original', origin: { triggerIds: [key('a2a', 'caller/01234567', 'original-task')] }, mandate: { basis: { rules: [] } }, createdAt: '2026-11-25T00:00:00Z' } as unknown as Ticket
  tickets.set(old.id, old)
  const deps = { path, engine: { decide: (trigger: string) => { const id = 'ticket-' + trigger; tickets.set(id, { ...old, id, origin: { ...old.origin, triggerIds: [trigger] } }); return { ticketId: id } } }, ticket: (id: string) => tickets.get(id), tickets: () => [...tickets.values()], trigger: (id: string) => triggers.get(id), pool: () => [], loaded: () => true, resolveMember: () => undefined, memberName: (id: string) => id, declares: () => true, setMember() {}, clearMember() {}, lastMemberOf: () => undefined, fileQuestion() {}, profiled: () => false, tellRouter() {}, now: () => '2026-11-25T00:00:00Z', logger: { info() {}, warn() {} } } as unknown as NamedDeps
  const returned = (n: number, original = 'original-task') => {
    const id = 'return-' + n
    triggers.set(id, { id, source: 'a2a', human: false, actor: { id: 'caller/01234567', source: 'a2a' }, text: '[A2A dispatch] ' + JSON.stringify({ rework: { of: original } }) + '\nrevise', meta: { proof: 'origin-claim' } } as Trigger)
    return id
  }
  return { path, tickets, triggers, deps, returned }
}
describe('authoritative rework lineage is not a title cache', () => {
  it('retains an in-flight edge across more than 500 unrelated accepted returns and restart', () => {
    const f = fixture(), named = new NamedDispatch(f.deps)
    for (let i = 0; i < 502; i++) expect(named.rework(f.returned(i))).toBe(true)
    const stored = JSON.parse(readFileSync(f.path, 'utf8'))
    expect(Object.keys(stored.reworks)).toHaveLength(500)
    expect(Object.keys(stored.reworkLinks)).toHaveLength(502)
    expect(new NamedDispatch(f.deps).reworkLink('ticket-return-0')).toEqual({ previous: 'original', event: 'return-0' })
  })
  it('does not use a seats edge whose accepting ticket was rolled back; replay repairs it', () => {
    const f = fixture(), named = new NamedDispatch(f.deps), trigger = f.returned(1)
    expect(named.rework(trigger)).toBe(true)
    f.tickets.delete('ticket-' + trigger) // model the outer ticket repository rollback after seats committed
    const restored = new NamedDispatch(f.deps)
    expect(restored.reworkLink('ticket-' + trigger)).toBeUndefined()
    expect(restored.rework(trigger)).toBe(true)
    expect(restored.reworkLink('ticket-' + trigger)?.previous).toBe('original')
  })
  it('keeps an unresolved return explicit instead of treating it as a new independent result', () => {
    const f = fixture(), named = new NamedDispatch(f.deps)
    expect(named.rework(f.returned(1, 'unknown-original'))).toBe(true)
    expect(() => new NamedDispatch(f.deps).reworkLink('ticket-return-1')).toThrow('lineage unavailable')
  })
  it('injects a save failure only after constructing a valid readable book and reaching acceptance', async () => {
    const f = fixture()
    writeFileSync(f.path, JSON.stringify({ seats: {}, named: {}, holds: {} }))
    const named = new NamedDispatch(f.deps), decide = vi.spyOn(f.deps.engine, 'decide')
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
    let saveReached = false
    vi.mocked(renameSync).mockImplementation((from, to) => {
      if (String(to) === f.path) { saveReached = true; throw Error('injected seats rename failure') }
      return actual.renameSync(from, to)
    })
    try {
      expect(() => named.rework(f.returned(1))).toThrow('injected seats rename failure')
      expect(decide).toHaveBeenCalledOnce(); expect(saveReached).toBe(true)
      expect(f.tickets.has('ticket-return-1')).toBe(true) // leaf fixture has no outer repository rollback
      expect(new NamedDispatch(f.deps).reworkLink('ticket-return-1')).toBeUndefined() // no edge was persisted
    } finally { vi.mocked(renameSync).mockImplementation(actual.renameSync); decide.mockRestore() }
    // Same path, same input, without the injected fault succeeds. superagent-named-dispatch.spec.ts covers the real outer rollback.
    expect(named.rework('return-1')).toBe(true)
    expect(new NamedDispatch(f.deps).reworkLink('ticket-return-1')?.previous).toBe('original')
  })
  it('separately refuses a malformed book at construction rather than claiming it exercised save', () => {
    const f = fixture()
    writeFileSync(f.path, '{broken')
    const named = new NamedDispatch(f.deps), decide = vi.spyOn(f.deps.engine, 'decide')
    expect(() => named.rework(f.returned(1))).toThrow('lineage store unavailable')
    expect(decide).not.toHaveBeenCalled()
  })
})
