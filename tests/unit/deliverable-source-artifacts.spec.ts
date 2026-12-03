// @vitest-environment node
/** R3: exercise the real A2aSource.send -> sendReply classification boundary. */
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync } from '../temp-dirs.ts'
import { A2aSource } from '../../src/superagent/host/a2a-source.ts'
import { key, type OutboundMessage, type TicketView } from '../../src/superagent/source-types.ts'
function fixture() {
  const calls: string[][] = [], ticket: TicketView = { id: 'ticket', attention: { id: 'attention' } } as TicketView
  let held = false, available = false
  const artifactsOf = vi.fn(() => { if (!available) throw Error('ledger pending or unreadable'); return [{ kind: 'deliverable', id: 'full-final-id' }] })
  const a2a = new A2aSource({ dir: mkdtempSync(join(tmpdir(), 'delivery-artifacts-')), homeUrl: () => 'http://127.0.0.1:1', apiKey: () => undefined, enabled: () => true, receive: () => 'accepted' as never, ticket: () => ticket,
    resultPending: () => held, artifactsOf, logger: { info() {}, warn() {} }, run: async args => { calls.push(args); return args[0] === 'admission' ? JSON.stringify({ admitted: true, rule: 'cli-deposit' }) : JSON.stringify({ delivered: true, class: 'sent' }) } })
  const message = (id: string): OutboundMessage => ({ id, ticketId: 'ticket', kind: 'reply', text: 'text', channel: { source: 'a2a', thread: 'thread', address: { caller: 'fixture/01234567', task: 'task-artifact-1234', context: 'context' } } })
  return { a2a, calls, artifactsOf, message, held: (v: boolean) => { held = v }, available: (v: boolean) => { available = v } }
}
describe('lazy formal-result delivery artifacts', () => {
  it('does not block attention, held progress or follow-ups on a broken/pending ledger', async () => {
    const f = fixture()
    await expect(f.a2a.send(f.message(key('attention-reply', 'attention')))).resolves.toBe('sent')
    expect(f.artifactsOf).not.toHaveBeenCalled()
    expect(f.calls.find(args => args[0] === 'receipt')).toContain('--attention')
    f.held(true)
    await expect(f.a2a.send(f.message('progress'))).resolves.toBe('sent')
    expect(f.artifactsOf).not.toHaveBeenCalled()
    expect(f.calls.some(args => args.includes('--artifacts'))).toBe(false)
    f.held(false)
    await expect(f.a2a.send(f.message('result'))).rejects.toThrow('ledger pending')
    expect(f.a2a.answered('task-artifact-1234')).toBe(false)
    f.available(true)
    await expect(f.a2a.send(f.message('result'))).resolves.toBe('sent')
    expect(f.a2a.answered('task-artifact-1234')).toBe(true)
    f.available(false)
    await expect(f.a2a.send(f.message('later-follow-up'))).resolves.toBe('sent')
    const results = f.calls.filter(args => args[0] === 'receipt' && !args.includes('--attention'))
    expect(results).toHaveLength(1)
    expect(JSON.parse(results[0]![results[0]!.indexOf('--artifacts') + 1]!)).toEqual([{ kind: 'deliverable', id: 'full-final-id' }])
  })
})
