// @vitest-environment node
/**
 * #1519 item 2: a split cleanup ignores each part request and confirms none still waits for an evaluation. A part request
 * queued again after its ignore (an older host re-evaluated one, or queued it when the owner took its sender card; #1526
 * refuses both now) waits in an Eval the cleanup holds from the router, so the Eval never expires. A retry of the split
 * decides it again and releases the cleanup. Each ignore decides the part request alone: a message it shares an Eval with
 * waits for an Eval of its own (review of #1536). A sender card a host before #1522 raised for a part request is taken back.
 */
import { cleanupBeforeTempDirs, mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SENDER_DECLINE, SENDER_TAKE, SENDER_TAKE_LIST, SuperagentHost } from '../../src/superagent/host/index.ts'

const ASKED = '请分成两项、由总工拆单分给两个成员'
const TEXT = '[ops] 写一段问候语。请分成两项、由总工拆单分给两个成员：甲 列出三种中文问候语；乙 从中挑一种并说明理由。'
const TEXT3 = '[ops] 写一段道别语。请分成两项、由总工拆单分给两个成员：甲 列出三种中文道别语；乙 从中挑一种并说明理由。'
const bot = 'market/0123456789abcdef'
const bot2 = 'market/fedcba9876543210'
const TASK = 'direct-000000000001'
const parts = [{ title: '甲：三种问候语', scope: '列出三种中文问候语' }, { title: '乙：挑一种', scope: '从中挑一种并说明理由' }]

/** A host whose team's router is session-r, with `listed` senders on its A2A list. */
async function teamHost(prefix: string, listed: readonly string[]) {
  const { routeItem, splitRequest } = await import('../../src/superagent/host/tools.ts')
  const time = { now: Date.parse('2026-11-11T17:00:00.000Z') }
  const deliveries: Array<[string, string]> = []
  const cli: string[][] = []
  const host = new SuperagentHost({ canvasTeam: (team: string) => team === 'team' ? { local: ['session-r', 'session-a', 'session-b'], remote: [] } : undefined,
    home: mkdtempSync(join(tmpdir(), prefix)), logger: { info: () => {}, warn: () => {} },
    deliverToSession: (session: string, text: string) => { deliveries.push([session, String(text)]); return true }, interval: () => () => {}, homeUrl: () => 'http://127.0.0.1:1',
    now: () => new Date(time.now).toISOString(), sessionName: (id: string) => id,
    runCli: async (args: string[]) => { cli.push(args); return args[0] === 'admission' ? JSON.stringify({ admitted: true, rule: 'cli-deposit' }) : '{}' } } as never)
  cleanupBeforeTempDirs(() => host.stop())
  expect(host.saveSettings({ canvas: 'team', router: 'session-r', sources: { a2a: true }, acceptMode: 'auto', bots: { a2a: [...listed] }, rules: [{ name: 'deps', text: 'Do what the market dispatches.' }] }, () => true)).toMatchObject({ ok: true })
  const receive = (id: string, context: string, task = TASK, text = TEXT, actor = bot): void => {
    host.engine.receive({ id, source: 'a2a', threads: [{ source: 'a2a', id: context }], actor: { source: 'a2a', id: actor }, human: false, addressed: 'direct', at: new Date(time.now).toISOString(), text,
      channel: { source: 'a2a', thread: `a2a:${context}`, address: { caller: actor, task, context } }, meta: { proof: 'cli-identity', admission: 'cli-deposit', taskId: task } } as never)
  }
  const settle = async (): Promise<void> => { for (let i = 0; i < 8; i++) { host.pass(); await new Promise(resolve => setTimeout(resolve, 5)) } }
  const accept = (trigger: string, title = 'Both') => routeItem(host, { trigger_id: trigger, kind: 'accept', title, scope: 'Both', reason: 'requested', rules: ['deps'] })
  const splitOf = (trigger: string) => ({ trigger_id: trigger, title: 'Both', scope: 'Both', reason: 'requested', rules: ['deps'], asked: ASKED, parts })
  const cleanup = (trigger: string) => (host as unknown as { splits: { cleanupFor: (t: string) => { triggers: string[]; released?: boolean } | undefined } }).splits.cleanupFor(trigger)
  const waiting = (id: string) => host.store.threads.list().filter(th => th.pending.includes(id) || th.evaluating?.triggerIds.includes(id) === true).map(th => ({ key: th.key, evaluating: th.evaluating?.triggerIds ?? null }))
  const ignores = (id: string) => host.store.decisions.list().filter(d => d.kind === 'ignore' && d.triggerIds.includes(id)).length
  const routerTexts = () => deliveries.filter(([session]) => session === 'session-r').map(([, text]) => text)
  const receipts = (task: string) => cli.filter(args => args[0] === 'receipt' && args.includes(task))
  return { host, receive, settle, accept, splitOf, splitRequest, cleanup, waiting, ignores, routerTexts, routerCards: () => routerTexts().length, receipts }
}

/**
 * The request from a listed sender, accepted, then the sender taken off the list: the split's cleanup is held (#1518).
 * `listed` stay on the list; `settle: false` leaves the part request undecided, as it is before any pass.
 */
async function heldCleanup(prefix: string, opts: { listed?: readonly string[]; settle?: boolean } = {}) {
  const s = await teamHost(prefix, [bot, ...(opts.listed ?? [])])
  s.receive('1', 'ctx-1')
  await s.settle()
  expect(s.accept('1')).toMatchObject({ ok: true })
  expect(s.host.saveSettings({ bots: { a2a: [...(opts.listed ?? [])] } }, () => true)).toMatchObject({ ok: true })
  const split = s.splitOf('1')
  expect(s.splitRequest(s.host, split)).toMatchObject({ ok: false, code: 'split-cleanup' })
  if (opts.settle !== false) await s.settle()
  return { ...s, split, partIds: s.cleanup('1')?.triggers ?? [] }
}

describe('#1519 item 2: a retry of the split takes back a part request that waits in an Eval after its ignore', () => {
  it('decides it again and releases the cleanup, so the request runs as one ticket', async () => {
    const s = await heldCleanup('sa-split-part-eval-again-')
    const part = s.partIds.find(id => s.ignores(id) > 0)!
    expect(part).toBeDefined()
    expect(s.waiting(part)).toEqual([])
    // The sender is back on the list, and the part request is queued again, as an older host did: it waits in an Eval that
    // the cleanup holds from the router.
    expect(s.host.saveSettings({ bots: { a2a: [bot] } }, () => true)).toMatchObject({ ok: true })
    expect(s.host.engine.reevaluate(part)).toBe(true)
    await s.settle()
    expect(s.waiting(part)).toEqual([{ key: 'a2a:ctx-1#part1', evaluating: [part] }])
    const cards = s.routerCards()
    const parent = s.host.store.tickets.list().find(t => t.origin.triggerId === '1')!.id
    const retry = s.splitRequest(s.host, s.split)
    expect(retry).toMatchObject({ ok: false, code: 'part', ticket_id: parent, error: expect.stringContaining(`the request was accepted as one ticket (${parent}) instead`) })
    expect(s.waiting(part)).toEqual([])
    expect(s.ignores(part)).toBe(2)
    expect(s.splitRequest(s.host, s.split)).toMatchObject({ ok: false, code: 'part', ticket_id: parent })
    await s.settle()
    expect(s.waiting(part)).toEqual([])
    expect(s.routerCards()).toBe(cards)
    expect(s.host.store.tickets.get(parent)?.assignments.at(-1)?.state).toBe('running')
  })

  it('decides it again while it is only queued, before a pass starts its Eval', async () => {
    const s = await heldCleanup('sa-split-part-eval-queued-')
    const part = s.partIds.find(id => s.ignores(id) > 0)!
    expect(s.host.saveSettings({ bots: { a2a: [bot] } }, () => true)).toMatchObject({ ok: true })
    expect(s.host.engine.reevaluate(part)).toBe(true)
    expect(s.waiting(part)).toEqual([{ key: 'a2a:ctx-1#part1', evaluating: null }])
    expect(s.splitRequest(s.host, s.split)).toMatchObject({ ok: false, code: 'part' })
    expect(s.waiting(part)).toEqual([])
    expect(s.ignores(part)).toBe(2)
  })

  it('takes it alone out of an Eval that also holds another message, which waits for an Eval of its own (review of #1536, S1)', async () => {
    const s = await heldCleanup('sa-split-part-eval-shared-')
    const part = s.partIds.find(id => s.ignores(id) > 0)!
    expect(s.host.saveSettings({ bots: { a2a: [bot] } }, () => true)).toMatchObject({ ok: true })
    expect(s.host.engine.reevaluate(part)).toBe(true)
    // A message whose conversation is named as the part's thread is, queued with it: one Eval holds both.
    s.receive('2', 'ctx-1#part1', 'direct-000000000002', '[ops] 另一件事')
    await s.settle()
    expect(s.waiting(part)).toEqual([{ key: 'a2a:ctx-1#part1', evaluating: [part, '2'] }])
    const cards = s.routerCards()
    expect(s.splitRequest(s.host, s.split)).toMatchObject({ ok: false, code: 'part' })
    expect(s.ignores(part)).toBe(2)
    expect(s.ignores('2')).toBe(0)
    expect(s.waiting(part)).toEqual([])
    expect(s.waiting('2')).toEqual([{ key: 'a2a:ctx-1#part1', evaluating: null }])
    await s.settle()
    expect(s.waiting('2')).toEqual([{ key: 'a2a:ctx-1#part1', evaluating: ['2'] }])
    expect(s.routerTexts().slice(cards).some(text => text.includes('另一件事'))).toBe(true)
  })

  it("ignores a part request alone the first time too: a listed sender's message in its Eval is not refused with the split's reason (review of #1536)", async () => {
    const s = await heldCleanup('sa-split-part-eval-first-', { listed: [bot2], settle: false })
    const part = s.partIds[0]!
    expect(s.ignores(part)).toBe(0)
    // Before any pass, a listed sender's message names the part's thread as its conversation: the pass puts both in one Eval.
    s.receive('2', 'ctx-1#part1', 'direct-000000000002', '[ops] 另一件事', bot2)
    await s.settle()
    expect(s.waiting(part)).toEqual([{ key: 'a2a:ctx-1#part1', evaluating: [part, '2'] }])
    const cards = s.routerCards()
    expect(s.splitRequest(s.host, s.split)).toMatchObject({ ok: false, code: 'part' })
    expect([s.ignores(part), s.ignores('2')]).toEqual([1, 0])
    await s.settle()
    expect(s.waiting('2')).toEqual([{ key: 'a2a:ctx-1#part1', evaluating: ['2'] }])
    expect(s.routerTexts().slice(cards).some(text => text.includes('另一件事'))).toBe(true)
    expect(s.receipts('direct-000000000002')).toEqual([])
  })

  it('releases two cleanups whose part requests wait in one Eval on the same thread (review of #1536, S2)', async () => {
    const s = await teamHost('sa-split-part-eval-two-', [bot])
    // Two requests in one A2A conversation: the first part of each is on the thread a2a:ctx-1#part1.
    s.receive('1', 'ctx-1')
    s.receive('3', 'ctx-1', 'direct-000000000003', TEXT3)
    await s.settle()
    expect(s.accept('1')).toMatchObject({ ok: true })
    expect(s.accept('3', 'Both 3')).toMatchObject({ ok: true })
    expect(s.host.saveSettings({ bots: { a2a: [] } }, () => true)).toMatchObject({ ok: true })
    expect(s.splitRequest(s.host, s.splitOf('1'))).toMatchObject({ ok: false, code: 'split-cleanup' })
    expect(s.splitRequest(s.host, s.splitOf('3'))).toMatchObject({ ok: false, code: 'split-cleanup' })
    await s.settle()
    const a = s.cleanup('1')!.triggers[0]!, b = s.cleanup('3')!.triggers[0]!
    // The sender is back on the list and both part requests are queued again, as an older host did: one Eval holds both.
    expect(s.host.saveSettings({ bots: { a2a: [bot] } }, () => true)).toMatchObject({ ok: true })
    expect([s.host.engine.reevaluate(a), s.host.engine.reevaluate(b)]).toEqual([true, true])
    await s.settle()
    expect(s.waiting(a)).toEqual([{ key: 'a2a:ctx-1#part1', evaluating: [a, b] }])
    expect(s.splitRequest(s.host, s.splitOf('1'))).toMatchObject({ ok: false, code: 'part' })
    expect(s.splitRequest(s.host, s.splitOf('3'))).toMatchObject({ ok: false, code: 'part' })
    expect([s.waiting(a), s.waiting(b)]).toEqual([[], []])
    expect([s.cleanup('1')?.released, s.cleanup('3')?.released]).toEqual([true, true])
  })
})

describe('#1519, the upgrade case: a sender card a host before #1522 raised for a part request', () => {
  it("is taken back on the next pass, so its sender's next message waits on a card of its own", async () => {
    const s = await heldCleanup('sa-split-part-sender-card-')
    const part = s.partIds.find(id => s.ignores(id) > 0)!
    const decisions = (s.host as unknown as { decisions: { propose: (input: unknown) => { ok: boolean }; open: () => Array<{ id: string; source: string; by: string }> } }).decisions
    const senderCards = () => decisions.open().filter(card => card.source === 'sender').map(card => card.by)
    // As a host before #1522 did: the part request, refused for its sender, waits on the owner's sender card.
    expect(decisions.propose({ source: 'sender', by: part, at: '2026-11-11T17:00:00.000Z', question: `${bot} 发来一条需求，发送方不在团队名单上：接不接？`,
      reason: '发送方不在团队的 A2A 名单上，团队不会自己接。', spec: { level: 'P1', options: [SENDER_TAKE, SENDER_TAKE_LIST, SENDER_DECLINE], recommended: SENDER_TAKE } })).toMatchObject({ ok: true })
    expect(senderCards()).toEqual([part])
    await s.settle()
    expect(senderCards()).toEqual([])
    // The sender, still off the list, sends another message: it gets a card of its own, which later passes leave alone.
    s.receive('4', 'ctx-4', 'direct-000000000004', '[ops] 另一件事')
    await s.settle()
    const own = decisions.open().filter(card => card.source === 'sender')
    expect(own.map(card => card.by)).toEqual(['4'])
    await s.settle()
    expect(decisions.open().filter(card => card.source === 'sender').map(card => card.id)).toEqual([own[0]!.id])
  })
})
