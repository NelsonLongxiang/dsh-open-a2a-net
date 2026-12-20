// @vitest-environment node
/**
 * #1519 item 2: a split cleanup ignores each part request and confirms none still waits for an evaluation. A part request
 * queued again after its ignore (an older host re-evaluated one, or queued it when the owner took its sender card; #1526
 * refuses both now) waits in an Eval the cleanup holds from the router, so the Eval never expires. A retry of the split
 * decides it again and releases the cleanup.
 */
import { cleanupBeforeTempDirs, mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SuperagentHost } from '../../src/superagent/host/index.ts'

const ASKED = '请分成两项、由总工拆单分给两个成员'
const TEXT = '[ops] 写一段问候语。请分成两项、由总工拆单分给两个成员：甲 列出三种中文问候语；乙 从中挑一种并说明理由。'
const bot = 'market/0123456789abcdef'
const TASK = 'direct-000000000001'
const parts = [{ title: '甲：三种问候语', scope: '列出三种中文问候语' }, { title: '乙：挑一种', scope: '从中挑一种并说明理由' }]

/** A host with the request from a listed sender, accepted, then the sender taken off the list: the split's cleanup is held (#1518). */
async function heldCleanup(prefix: string) {
  const { routeItem, splitRequest } = await import('../../src/superagent/host/tools.ts')
  const time = { now: Date.parse('2026-11-11T17:00:00.000Z') }
  const deliveries: Array<[string, string]> = []
  const host = new SuperagentHost({ canvasTeam: (team: string) => team === 'team' ? { local: ['session-r', 'session-a', 'session-b'], remote: [] } : undefined,
    home: mkdtempSync(join(tmpdir(), prefix)), logger: { info: () => {}, warn: () => {} },
    deliverToSession: (session: string, text: string) => { deliveries.push([session, String(text)]); return true }, interval: () => () => {}, homeUrl: () => 'http://127.0.0.1:1',
    now: () => new Date(time.now).toISOString(), sessionName: (id: string) => id,
    runCli: async (args: string[]) => args[0] === 'admission' ? JSON.stringify({ admitted: true, rule: 'cli-deposit' }) : '{}' } as never)
  cleanupBeforeTempDirs(() => host.stop())
  expect(host.saveSettings({ canvas: 'team', router: 'session-r', sources: { a2a: true }, acceptMode: 'auto', bots: { a2a: [bot] }, rules: [{ name: 'deps', text: 'Do what the market dispatches.' }] }, () => true)).toMatchObject({ ok: true })
  const receive = (id: string, context: string, task = TASK, text = TEXT): void => {
    host.engine.receive({ id, source: 'a2a', threads: [{ source: 'a2a', id: context }], actor: { source: 'a2a', id: bot }, human: false, addressed: 'direct', at: new Date(time.now).toISOString(), text,
      channel: { source: 'a2a', thread: `a2a:${context}`, address: { caller: bot, task, context } }, meta: { proof: 'cli-identity', admission: 'cli-deposit', taskId: task } } as never)
  }
  receive('1', 'ctx-1')
  const settle = async (): Promise<void> => { for (let i = 0; i < 8; i++) { host.pass(); await new Promise(resolve => setTimeout(resolve, 5)) } }
  await settle()
  expect(routeItem(host, { trigger_id: '1', kind: 'accept', title: 'Both', scope: 'Both', reason: 'requested', rules: ['deps'] })).toMatchObject({ ok: true })
  expect(host.saveSettings({ bots: { a2a: [] } }, () => true)).toMatchObject({ ok: true })
  const split = { trigger_id: '1', title: 'Both', scope: 'Both', reason: 'requested', rules: ['deps'], asked: ASKED, parts }
  expect(splitRequest(host, split)).toMatchObject({ ok: false, code: 'split-cleanup' })
  await settle()
  const partIds = [...new Set(host.store.decisions.list().flatMap(d => d.triggerIds).filter(id => id.startsWith('split-')))]
  const waiting = (id: string) => host.store.threads.list().filter(th => th.pending.includes(id) || th.evaluating?.triggerIds.includes(id) === true).map(th => ({ key: th.key, evaluating: th.evaluating?.triggerIds ?? null }))
  const ignores = (id: string) => host.store.decisions.list().filter(d => d.kind === 'ignore' && d.triggerIds.includes(id)).length
  const routerCards = () => deliveries.filter(([session]) => session === 'session-r').length
  return { host, settle, split, splitRequest, partIds, waiting, ignores, routerCards, receive }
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

  it('leaves an Eval that also holds another message: deciding it would ignore that message too', async () => {
    const s = await heldCleanup('sa-split-part-eval-shared-')
    const part = s.partIds.find(id => s.ignores(id) > 0)!
    expect(s.host.saveSettings({ bots: { a2a: [bot] } }, () => true)).toMatchObject({ ok: true })
    expect(s.host.engine.reevaluate(part)).toBe(true)
    // A message whose conversation is named as the part's thread is, queued with it: one Eval holds both.
    s.receive('2', 'ctx-1#part1', 'direct-000000000002', '[ops] 另一件事')
    await s.settle()
    expect(s.waiting(part)).toEqual([{ key: 'a2a:ctx-1#part1', evaluating: [part, '2'] }])
    expect(s.splitRequest(s.host, s.split)).toMatchObject({ ok: false, code: 'split-cleanup', error: expect.stringContaining('part trigger still waits for evaluation') })
    expect(s.ignores('2')).toBe(0)
    expect(s.ignores(part)).toBe(1)
  })
})
