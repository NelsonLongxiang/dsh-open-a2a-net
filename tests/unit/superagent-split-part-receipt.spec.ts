// @vitest-environment node
/**
 * #1515, #1518: a part request of a split is the host's copy of the request. When a split fails and a part request is
 * ignored or goes unjudged, the requester hears nothing about that part and the owner gets no sender card about it: the
 * request's one formal answer is its ticket's ending receipt.
 */
import { cleanupBeforeTempDirs, mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { A2aReceipts, UNAVAILABLE_RECEIPT_GRACE_MS } from '../../src/superagent/host/receipts.ts'
import { JsonRepositories } from '../../src/superagent/host/store.ts'
import type { A2aSource } from '../../src/superagent/host/a2a-source.ts'
import type { Trigger } from '../../src/superagent/upstream/dsh-superagent/src/core/index.ts'

const ASKED = '请分成两项、由总工拆单分给两个成员'
const TEXT = '[ops] 写一段问候语。请分成两项、由总工拆单分给两个成员：甲 列出三种中文问候语；乙 从中挑一种并说明理由。'
const bot = 'market/0123456789abcdef'
const TASK = 'direct-000000000001'
const parts = [{ title: '甲：三种问候语', scope: '列出三种中文问候语' }, { title: '乙：挑一种', scope: '从中挑一种并说明理由' }]

/** A host with a stubbed CLI that has the request, from a sender on the team's list or not. */
function mount(listed: boolean) {
  const time = { now: Date.parse('2026-11-11T17:00:00.000Z') }
  const calls: string[][] = []
  const host = new SuperagentHost({ canvasTeam: (team: string) => team === 'team' ? { local: ['session-r', 'session-a', 'session-b'], remote: [] } : undefined,
    home: mkdtempSync(join(tmpdir(), 'sa-split-part-receipt-')), logger: { info: () => {}, warn: () => {} },
    deliverToSession: () => true, interval: () => () => {}, homeUrl: () => 'http://127.0.0.1:1', now: () => new Date(time.now).toISOString(), sessionName: (id: string) => id,
    runCli: async (args: string[]) => { calls.push(args); return args[0] === 'admission' ? JSON.stringify({ admitted: true, rule: 'cli-deposit' }) : '{}' } } as never)
  cleanupBeforeTempDirs(() => host.stop())
  expect(host.saveSettings({ canvas: 'team', router: 'session-r', sources: { a2a: true }, acceptMode: 'auto', ...(listed ? { bots: { a2a: [bot] } } : {}), rules: [{ name: 'deps', text: 'Do what the market dispatches.' }] }, () => true)).toMatchObject({ ok: true })
  host.engine.receive({ id: '1', source: 'a2a', threads: [{ source: 'a2a', id: 'ctx-1' }], actor: { source: 'a2a', id: bot }, human: false, addressed: 'direct', at: new Date(time.now).toISOString(), text: TEXT,
    channel: { source: 'a2a', thread: 'a2a:ctx-1', address: { caller: bot, task: TASK, context: 'ctx-1' } }, meta: { proof: 'cli-identity', admission: 'cli-deposit', taskId: TASK } } as never)
  const settle = async (): Promise<void> => { for (let i = 0; i < 8; i++) { host.pass(); await new Promise(resolve => setTimeout(resolve, 5)) } }
  // The formal receipts the requester's task got, by outcome (an acknowledgement is not one).
  const outcomes = (): string[] => calls.filter(a => a[0] === 'receipt' && a[1] === TASK && a.includes('--outcome')).map(a => a[a.indexOf('--outcome') + 1]!)
  const acknowledged = (): number => calls.filter(a => a[0] === 'receipt' && a[1] === TASK && a.includes('--acknowledged')).length
  return { host, settle, outcomes, acknowledged }
}

describe('#1515 a failed split tells the requester only how the request ended', () => {
  it('sends no outcome receipt for an ignored part request, and the ending receipt when the request\'s ticket ends', async () => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    const { host, settle, outcomes } = mount(true)
    host.pass()
    // The second part's accept fails; the cleanup stops the first part and ignores the second part's request, and the
    // request runs as one ticket.
    const decide = host.engine.decide.bind(host.engine)
    let calls = 0
    ;(host.engine as unknown as { decide: unknown }).decide = (id: string, outcome: unknown) => { calls += 1; if (calls === 3) throw new Error('synthetic failure'); return decide(id as never, outcome as never) }
    const out = splitRequest(host, { trigger_id: '1', title: 'Both', scope: 'Both', reason: 'requested', rules: ['deps'], asked: ASKED, parts })
    expect(out).toMatchObject({ ok: false, code: 'part' })
    const ignored = host.store.decisions.list().filter(d => d.kind === 'ignore').flatMap(d => d.triggerIds)
    expect(ignored.some(id => id.startsWith('split-'))).toBe(true)
    await settle()
    expect(outcomes()).toEqual([])
    host.engine.stopTicket(out.ticket_id as string, 'done by the owner')
    await settle()
    expect(outcomes()).toEqual(['abandoned'])
  })

  it('#1518: raises no sender card about a part refused after its sender left the list, and a repeat of the split runs the request as one ticket', async () => {
    const { routeItem, splitRequest } = await import('../../src/superagent/host/tools.ts')
    const { host, settle, outcomes, acknowledged } = mount(true)
    await settle()
    const senderCards = () => host.decisionCards().filter(card => card.source === 'sender')
    expect(routeItem(host, { trigger_id: '1', kind: 'accept', title: 'Both', scope: 'Both', reason: 'requested', rules: ['deps'] })).toMatchObject({ ok: true })
    // The owner takes the sender off the list. Nobody took the request on a card, so the gate refuses the part requests
    // `botNotListed` (#1519 covers only a take) and the cleanup cannot confirm on this call.
    expect(host.saveSettings({ bots: { a2a: [] } }, () => true)).toMatchObject({ ok: true })
    const split = { trigger_id: '1', title: 'Both', scope: 'Both', reason: 'requested', rules: ['deps'], asked: ASKED, parts }
    expect(splitRequest(host, split)).toMatchObject({ ok: false, code: 'split-cleanup' })
    await settle()
    expect(senderCards()).toEqual([])
    // The parent was handed to a member when the request was accepted, before the split, so it already runs: what the repeat
    // changes is the cleanup, held until then (review of #1526, nit 3).
    const parent = host.store.tickets.list().find(t => t.origin.triggerId === '1')!.id
    expect(host.store.tickets.get(parent)?.assignments.at(-1)?.state).toBe('running')
    expect(host.splits.cleanupHeld(parent, '1')).toBe(true)
    // The engine's ignore of the part settles the cleanup: the repeat the answer asks for runs the request as one ticket.
    const again = splitRequest(host, split)
    expect(again).toMatchObject({ ok: false, code: 'part', ticket_id: parent })
    expect(host.splits.cleanupHeld(parent, '1')).toBe(false)
    await settle()
    expect(host.store.tickets.get(parent)?.assignments.at(-1)?.state).toBe('running')
    expect(senderCards()).toEqual([])
    // The requester heard once that the request was taken, and nothing about its parts.
    expect(acknowledged()).toBe(1)
    expect(outcomes()).toEqual([])
    host.engine.stopTicket(again.ticket_id as string, 'done by the owner')
    await settle()
    expect(outcomes()).toEqual(['abandoned'])
  })

  it('#1518: gives a part request\'s unavailable or botNotListed decision no receipt and no sender hold, and looks at it once', () => {
    const store = new JsonRepositories('')
    const at = '2026-12-04T00:00:00.000Z'
    const now = new Date(Date.parse(at) + UNAVAILABLE_RECEIPT_GRACE_MS + 60_000).toISOString()
    const trigger = (id: string, threadKey: string, task: string, meta: Record<string, unknown>): Trigger => ({
      id, source: 'a2a', at, actor: { source: 'a2a', id: 'bot/1' }, text: `request ${id}`, meta,
      channel: { source: 'a2a', thread: threadKey, address: { caller: 'bot/1', task } },
    } as unknown as Trigger)
    const rows: Array<[string, string, string, Record<string, unknown>, 'unavailable' | 'ignore', string]> = [
      ['split-p-1', 'a2a:ctx-1#part1', 'task-1', { splitOf: 'parent-ticket' }, 'unavailable', 'timeout'],
      ['split-p-2', 'a2a:ctx-1#part2', 'task-1', { splitOf: 'parent-ticket' }, 'ignore', 'botNotListed'],
      // A message of a sender not on the list, which does reach the hold.
      ['request-3', 'a2a:ctx-3', 'task-3', {}, 'ignore', 'botNotListed'],
    ]
    for (const [id, threadKey, task, meta, kind, code] of rows) {
      store.triggers.save(trigger(id, threadKey, task, meta))
      store.threads.save({ key: threadKey, ref: { source: 'a2a', id: threadKey }, createdAt: at, lastAt: at, subscriptions: [], pending: [] })
      store.decisions.save({ id: `decision-${id}`, threadKey, kind, at, triggerIds: [id], reason: [{ code }] } as never)
    }
    const a2a = { answered: () => false, acknowledge: vi.fn(async () => 'sent' as const), send: vi.fn(async () => 'sent' as const) } as unknown as A2aSource
    const senderHold = vi.fn((_triggerId: string) => 'hold' as const)
    const receipts = new A2aReceipts({ store, a2a, a2aOn: () => true, now: () => now, ledger: () => 'owed', senderHold, logger: { info() {}, warn() {} } })
    receipts.tick()
    receipts.tick()
    expect(a2a.send).not.toHaveBeenCalled()
    expect(senderHold.mock.calls.map(([id]) => id)).toEqual(['request-3', 'request-3'])
    expect((a2a.acknowledge as unknown as { mock: { calls: Array<[{ task?: string }]> } }).mock.calls.map(([address]) => address.task)).toEqual(['task-3'])
    // Both part requests are marked on the first pass, so no later pass looks at them again.
    expect(receipts.cacheSizes().outcomeReceipted).toBe(2)
  })
})
