// @vitest-environment node
/**
 * Review of #1539 (S1): a split's cleanup released, then one of its part requests queued again by a host before #1526 (a
 * person re-evaluated it, or the owner took its `sender` card). The Eval holding it was kept from the router and nothing
 * decided it: the repeat call answered `part`, and once retention dropped the journal the Eval reached the router.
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

async function teamHost(prefix: string, listed: readonly string[], keepDays?: number) {
  const { routeItem, splitRequest } = await import('../../src/superagent/host/tools.ts')
  const time = { now: Date.parse('2026-11-11T17:00:00.000Z') }
  const deliveries: Array<[string, string]> = []
  const host = new SuperagentHost({ canvasTeam: (team: string) => team === 'team' ? { local: ['session-r', 'session-a', 'session-b'], remote: [] } : undefined,
    home: mkdtempSync(join(tmpdir(), prefix)), logger: { info: () => {}, warn: () => {} },
    deliverToSession: (session: string, text: string) => { deliveries.push([session, String(text)]); return true }, interval: () => () => {}, homeUrl: () => 'http://127.0.0.1:1',
    now: () => new Date(time.now).toISOString(), sessionName: (id: string) => id, ...(keepDays !== undefined ? { stateKeepDays: keepDays } : {}),
    runCli: async (args: string[]) => args[0] === 'admission' ? JSON.stringify({ admitted: true, rule: 'cli-deposit' }) : '{}' } as never)
  cleanupBeforeTempDirs(() => host.stop())
  expect(host.saveSettings({ canvas: 'team', router: 'session-r', sources: { a2a: true }, acceptMode: 'auto', bots: { a2a: [...listed] }, rules: [{ name: 'deps', text: 'Do what the market dispatches.' }] }, () => true)).toMatchObject({ ok: true })
  const receive = (id: string, context: string, task = TASK, text = TEXT): void => {
    host.engine.receive({ id, source: 'a2a', threads: [{ source: 'a2a', id: context }], actor: { source: 'a2a', id: bot }, human: false, addressed: 'direct', at: new Date(time.now).toISOString(), text,
      channel: { source: 'a2a', thread: `a2a:${context}`, address: { caller: bot, task, context } }, meta: { proof: 'cli-identity', admission: 'cli-deposit', taskId: task } } as never)
  }
  const settle = async (n = 8): Promise<void> => { for (let i = 0; i < n; i++) { host.pass(); await new Promise(resolve => setTimeout(resolve, 5)) } }
  const split = { trigger_id: '1', title: 'Both', scope: 'Both', reason: 'requested', rules: ['deps'], asked: ASKED, parts }
  const cleanup = (trigger: string) => (host as unknown as { splits: { cleanupFor: (t: string) => { triggers: string[]; released?: boolean } | undefined } }).splits.cleanupFor(trigger)
  const routerTexts = () => deliveries.filter(([session]) => session === 'session-r').map(([, text]) => text)
  const ignores = (id: string): number => host.store.decisions.list().filter(d => d.kind === 'ignore' && d.triggerIds.includes(id)).length
  const waits = (id: string): boolean => host.store.threads.list().some(th => th.pending.includes(id) || th.evaluating?.triggerIds.includes(id) === true)
  return { host, receive, settle, routeItem, splitRequest, split, cleanup, routerTexts, ignores, waits, time }
}

/**
 * #1518 route to a released cleanup, then the state a host before #1526 could leave: request '1' from a listed sender,
 * accepted, the sender taken off the list, split (cleanup held), the router's repeat call (released). The sender is listed
 * again, part request `part` is queued again, and message '2' arrives on the part's thread, so they share an Eval.
 */
async function requeuedAfterRelease(prefix: string, keepDays?: number) {
  const s = await teamHost(prefix, [bot], keepDays)
  s.receive('1', 'ctx-1')
  await s.settle()
  expect(s.routeItem(s.host, { trigger_id: '1', kind: 'accept', title: 'Both', scope: 'Both', reason: 'requested', rules: ['deps'] })).toMatchObject({ ok: true })
  expect(s.host.saveSettings({ bots: { a2a: [] } }, () => true)).toMatchObject({ ok: true })
  expect(s.splitRequest(s.host, s.split)).toMatchObject({ ok: false, code: 'split-cleanup' })
  await s.settle()
  const partIds = s.cleanup('1')?.triggers ?? []
  const index = partIds.findIndex(id => s.ignores(id) > 0)
  const part = partIds[index]!
  expect(s.splitRequest(s.host, s.split)).toMatchObject({ ok: false, code: 'part' })
  expect(s.cleanup('1')?.released).toBe(true)
  expect(s.host.saveSettings({ bots: { a2a: [bot] } }, () => true)).toMatchObject({ ok: true })
  expect(s.host.engine.reevaluate(part)).toBe(true)
  s.receive('2', `ctx-1#part${String(index + 1)}`, 'direct-000000000002', '[ops] 另一件事')
  expect(s.waits(part)).toBe(true)
  return { ...s, part, cards: s.routerTexts().length }
}

describe('a released cleanup\'s part request queued again (review of #1539, S1)', () => {
  it('a pass decides it again, alone, and the message that shared its Eval reaches the router', async () => {
    const s = await requeuedAfterRelease('released-pass-')
    await s.settle()
    expect(s.waits(s.part)).toBe(false)
    expect(s.ignores(s.part)).toBe(2)
    const later = s.routerTexts().slice(s.cards)
    expect(later.some(t => t.includes('另一件事'))).toBe(true)
    expect(later.some(t => t.includes('[part '))).toBe(false)
  })

  it('the repeat call decides it again too, before any pass, as S2a says', async () => {
    const s = await requeuedAfterRelease('released-retry-')
    expect(s.splitRequest(s.host, s.split)).toMatchObject({ ok: false, code: 'part' })
    expect(s.waits(s.part)).toBe(false)
    expect(s.ignores(s.part)).toBe(2)
  })

  it('retention keeps the journal while the part request waits, so its Eval never reaches the router, and drops it after', async () => {
    const s = await requeuedAfterRelease('released-prune-', 2)
    const parent = s.host.store.tickets.list().find(t => t.origin.triggerId === '1')!.id
    s.host.engine.stopTicket(parent, 'done by the owner')
    const tick = (s.host as unknown as { stateRetentionTick: () => void }).stateRetentionTick.bind(s.host)
    for (let i = 0; i < 4; i++) { s.time.now += 3 * 24 * 3_600_000; tick() }
    expect(s.host.store.tickets.get(parent)).toBeUndefined()
    expect(s.waits(s.part)).toBe(true)
    expect(s.cleanup('1')).toBeDefined()
    await s.settle()
    expect(s.waits(s.part)).toBe(false)
    const later = s.routerTexts().slice(s.cards)
    expect(later.some(t => t.includes('[part '))).toBe(false)
    expect(later.some(t => t.includes('另一件事'))).toBe(true)
    // The next prune takes the journal now that no part request of it waits. A retention run prunes the split journals only
    // after it archives a row, so the step is called here directly.
    ;(s.host as unknown as { pruneSplits: () => void }).pruneSplits()
    expect(s.cleanup('1')).toBeUndefined()
  })
})
