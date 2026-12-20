// @vitest-environment node
/**
 * #1003 review P2-1: when a split fails after its parent was accepted, the parts it already created must not survive
 * beside the parent. The parent then runs the request as one ticket, and nothing is executed twice.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const bot = 'market/0123456789abcdef'
const TEXT = '[ops] 写一段问候语。请分成两项、由总工拆单分给两个成员：甲 列出三种中文问候语；乙 从中挑一种并说明理由。'
const ASKED = '请分成两项、由总工拆单分给两个成员'
const parts = [{ title: '甲：三种问候语', scope: '列出三种中文问候语' }, { title: '乙：挑一种', scope: '从中挑一种并说明理由' }]

/** The same fixture as superagent-split.spec.ts: members resolvable, the accept matches a rule. */
async function team(home = mkdtempSync(join(tmpdir(), 'sa-split-atomic-'))) {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const host = new SuperagentHost({ canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-a', 'session-b'], remote: [] } : undefined,
    home, logger: { info: () => {}, warn: () => {} }, deliverToSession: () => true, interval: () => () => {},
    homeUrl: () => 'http://127.0.0.1:1', now: () => new Date(Date.parse('2026-11-11T17:00:00.000Z')).toISOString(), sessionName: (id: string) => id,
    runCli: async (args: string[]) => (args[0] === 'admission' ? JSON.stringify({ admitted: true, rule: 'cli-deposit' }) : '{}') } as never)
  expect(host.saveSettings({ canvas: 'team', router: 'session-r', sources: { a2a: true }, acceptMode: 'auto', bots: { a2a: [bot] }, rules: [{ name: 'deps', text: 'Do what the market dispatches.' }] }, () => true)).toMatchObject({ ok: true })
  host.engine.receive({ id: '1', source: 'a2a', threads: [{ source: 'a2a', id: 'ctx-1' }], actor: { source: 'a2a', id: bot }, human: false, addressed: 'direct', at: '2026-11-11T17:00:00.000Z', text: TEXT,
    channel: { source: 'a2a', thread: 'a2a:ctx-1', address: { caller: bot, task: 'direct-000000000001', context: 'ctx-1' } }, meta: { proof: 'cli-identity', admission: 'cli-deposit', taskId: 'direct-000000000001' } } as never)
  host.pass()
  return host
}

/** Fail the n-th decide (1 is the parent's accept), so a chosen part fails after earlier parts were created. */
function failing(host: Awaited<ReturnType<typeof team>>, nth: number): void {
  const decide = host.engine.decide.bind(host.engine)
  let calls = 0
  ;(host.engine as unknown as { decide: unknown }).decide = (id: string, outcome: unknown) => {
    calls += 1
    if (calls === nth) throw new Error('synthetic part failure')
    return decide(id as never, outcome as never)
  }
}

const settle = async (host: Awaited<ReturnType<typeof team>>): Promise<void> => {
  for (let i = 0; i < 20; i++) { host.pass(); await new Promise(resolve => setTimeout(resolve, 5)) }
}

describe('a split that fails after its parent was accepted leaves no part behind (#1003 review P2-1)', () => {
  it('R1: a failed stop holds parent and child across passes and restart; explicit retry cleans before releasing', async () => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    const home = mkdtempSync(join(tmpdir(), 'sa-split-stop-'))
    const host = await team(home)
    const input = { trigger_id: '1', title: 'Both', scope: 'Both', reason: 'requested', rules: ['deps'], asked: ASKED, parts }
    failing(host, 3)
    const stop = host.engine.stopTicket.bind(host.engine)
    host.engine.stopTicket = () => { throw Error('synthetic stop failure') }
    const out = splitRequest(host, input)
    expect(out).toMatchObject({ ok: false, code: 'split-cleanup' })
    expect(String(out.error)).not.toContain('accepted as one ticket')
    await settle(host)
    expect(host.executor.list()).toEqual([])
    expect(host.store.tickets.open()).toHaveLength(2)
    host.engine.stopTicket = stop
    await host.stop()
    const reopened = await team(home)
    try {
      await settle(reopened)
      expect(reopened.executor.list()).toEqual([])
      const retry = splitRequest(reopened, input)
      expect(retry).toMatchObject({ ok: false, code: 'part', ticket_id: out.ticket_id })
      await settle(reopened)
      expect(reopened.store.tickets.open().map(t => t.id)).toEqual([out.ticket_id])
      expect(reopened.executor.list().map(b => b.ticketId)).toEqual([out.ticket_id])
    } finally { await reopened.stop() }
  })

  it('R2: a received part whose accept throws is terminally ignored, not left pending for another ticket', async () => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    const host = await team()
    failing(host, 3)
    try {
      const out = splitRequest(host, { trigger_id: '1', title: 'Both', scope: 'Both', reason: 'requested', rules: ['deps'], asked: ASKED, parts })
      expect(out).toMatchObject({ ok: false, code: 'part' })
      await settle(host)
      const failed = host.store.decisions.list().find(d => d.kind === 'ignore' && d.triggerIds.some(id => id.startsWith('split-')))
      expect(failed).toBeDefined()
      // #1555: the host ignored it, not a card: its audit says so, and its reason has no `ignoredFromCard`.
      expect(failed!.audit).toEqual({ by: 'host' })
      expect(failed!.reason.map(r => r.code)).not.toContain('ignoredFromCard')
      for (const thread of host.store.threads.active()) {
        expect(thread.pending.some(id => id.startsWith('split-'))).toBe(false)
        expect(thread.evaluating?.triggerIds.some(id => id.startsWith('split-')) ?? false).toBe(false)
      }
      expect(host.executor.list().map(b => b.ticketId)).toEqual([out.ticket_id])
    } finally { await host.stop() }
  })

  it('#1555: an ignore decided through the decide tool, as from its card, still reads as taken from its card', async () => {
    const { routeItem } = await import('../../src/superagent/host/tools.ts')
    const host = await team()
    try {
      expect(routeItem(host, { trigger_id: '1', kind: 'ignore', reason: 'not for this team' })).toMatchObject({ ok: true })
      const ignored = host.store.decisions.list().find(d => d.kind === 'ignore' && d.triggerIds.includes('1'))
      expect(ignored).toBeDefined()
      expect(ignored!.audit).toBeUndefined()
      expect(ignored!.reason.map(r => r.code)).toContain('ignoredFromCard')
    } finally { await host.stop() }
  })

  it('R2: receive may persist then throw; its trigger is still settled before parent fallback', async () => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    const host = await team()
    const receive = host.engine.receive.bind(host.engine)
    host.engine.receive = trigger => {
      const result = receive(trigger)
      if (trigger.id.startsWith('split-')) throw Error('synthetic post-persist receive failure')
      return result
    }
    try {
      const out = splitRequest(host, { trigger_id: '1', title: 'Both', scope: 'Both', reason: 'requested', rules: ['deps'], asked: ASKED, parts })
      expect(out).toMatchObject({ ok: false, code: 'part' })
      expect(host.store.decisions.list().some(d => d.kind === 'ignore' && d.triggerIds.some(id => id.startsWith('split-')))).toBe(true)
      await settle(host)
      expect(host.executor.list().map(b => b.ticketId)).toEqual([out.ticket_id])
    } finally { await host.stop() }
  })

  it('R1: release persistence failure retains the hold in memory and on reload', async () => {
    const { SplitBook } = await import('../../src/superagent/host/split.ts')
    const path = join(mkdtempSync(join(tmpdir(), 'sa-split-journal-')), 'split.json')
    const book = new SplitBook(path)
    book.cleanup('parent', 'origin', ['child'], ['part'], 'synthetic failure')
    const writable = book as unknown as { save: () => void }
    writable.save = () => { throw Error('synthetic journal write failure') }
    expect(() => book.cleanupReleased('origin')).toThrow('synthetic journal write failure')
    expect(book.cleanupHeld('parent', 'origin')).toBe(true)
    expect(new SplitBook(path).cleanupHeld('parent', 'origin')).toBe(true)
  })

  it('R1: an unconfirmed stop returning without ending a child cannot release the parent', async () => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    const host = await team()
    failing(host, 3)
    host.engine.stopTicket = id => host.store.tickets.get(id)!
    try {
      const out = splitRequest(host, { trigger_id: '1', title: 'Both', scope: 'Both', reason: 'requested', rules: ['deps'], asked: ASKED, parts })
      expect(out).toMatchObject({ ok: false, code: 'split-cleanup' })
      await settle(host)
      expect(host.executor.list()).toEqual([])
    } finally { await host.stop() }
  })

  it('R2: accept may commit then throw; the ticket is discovered from its trigger decision and stopped', async () => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    const host = await team()
    const decide = host.engine.decide.bind(host.engine)
    host.engine.decide = (id, outcome) => {
      const decision = decide(id, outcome)
      if (id.startsWith('split-') && outcome.kind === 'accept') throw Error('synthetic post-commit accept failure')
      return decision
    }
    try {
      const out = splitRequest(host, { trigger_id: '1', title: 'Both', scope: 'Both', reason: 'requested', rules: ['deps'], asked: ASKED, parts })
      expect(out).toMatchObject({ ok: false, code: 'part' })
      await settle(host)
      expect(host.store.tickets.open().map(t => t.id)).toEqual([out.ticket_id])
      expect(host.executor.list().map(b => b.ticketId)).toEqual([out.ticket_id])
    } finally { await host.stop() }
  })

  it('R2: trigger settlement failure does not release the parent', async () => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    const host = await team()
    const decide = host.engine.decide.bind(host.engine)
    host.engine.decide = (id, outcome) => {
      if (id.startsWith('split-')) throw Error('synthetic accept and ignore failure')
      return decide(id, outcome)
    }
    try {
      const out = splitRequest(host, { trigger_id: '1', title: 'Both', scope: 'Both', reason: 'requested', rules: ['deps'], asked: ASKED, parts })
      expect(out).toMatchObject({ ok: false, code: 'split-cleanup' })
      await settle(host)
      expect(host.executor.list()).toEqual([])
    } finally { await host.stop() }
  })

  it('stops the part it already created and lets the parent run the request once', async () => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    const host = await team()
    failing(host, 3)
    const out = splitRequest(host, { trigger_id: '1', title: '问候语（两项）', scope: '写一段问候语', reason: '需求要求分成两项', rules: ['deps'], asked: ASKED, parts })
    expect(out).toMatchObject({ ok: false, code: 'part' })
    const parent = out.ticket_id as string
    const tickets = host.store.tickets.list()
    expect(tickets.filter(t => t.ended === undefined).map(t => t.id)).toEqual([parent])
    const created = tickets.filter(t => t.id !== parent)
    expect(created).toHaveLength(1)
    expect(created[0]!.ended).toMatchObject({ outcome: 'stopped' })
    expect(host.splits.parentIds()).toEqual([])
    await settle(host)
    expect(host.executor.list().map(b => b.ticketId)).toEqual([parent])
    await host.stop()
  })

  it('creates no part when the first part fails, and the parent still runs once', async () => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    const host = await team()
    failing(host, 2)
    const out = splitRequest(host, { trigger_id: '1', title: '问候语（两项）', scope: '写一段问候语', reason: '需求要求分成两项', rules: ['deps'], asked: ASKED, parts })
    expect(out).toMatchObject({ ok: false, code: 'part' })
    const parent = out.ticket_id as string
    expect(host.store.tickets.list().map(t => t.id)).toEqual([parent])
    expect(host.splits.parentIds()).toEqual([])
    await settle(host)
    expect(host.executor.list().map(b => b.ticketId)).toEqual([parent])
    await host.stop()
  })
})
