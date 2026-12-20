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
  const warns: string[] = []
  const host = new SuperagentHost({ canvasTeam: (team: string) => team === 'team' ? { local: ['session-r', 'session-a', 'session-b'], remote: [] } : undefined,
    home: mkdtempSync(join(tmpdir(), prefix)), logger: { info: () => {}, warn: (...args: unknown[]) => { warns.push(args.map(String).join(' ')) } },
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
  return { host, receive, settle, routeItem, splitRequest, split, cleanup, routerTexts, ignores, waits, time, warns }
}

/**
 * #1518 route to a released cleanup, then the state a host before #1526 could leave: request '1' from a listed sender,
 * accepted, the sender taken off the list, split (cleanup held), the router's repeat call (released). The sender is listed
 * again, part request `part` is queued again, and message '2' arrives on the part's thread, so they share an Eval.
 */
async function requeuedAfterRelease(prefix: string, keepDays?: number, o: { readonly relist?: boolean; readonly other?: boolean } = {}) {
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
  if (o.relist !== false) expect(s.host.saveSettings({ bots: { a2a: [bot] } }, () => true)).toMatchObject({ ok: true })
  expect(s.host.engine.reevaluate(part)).toBe(true)
  if (o.other !== false) s.receive('2', `ctx-1#part${String(index + 1)}`, 'direct-000000000002', '[ops] 另一件事')
  expect(s.waits(part)).toBe(true)
  return { ...s, part, partKey: `a2a:ctx-1#part${String(index + 1)}`, cards: s.routerTexts().length }
}

describe('a released cleanup\'s part request queued again (review of #1539, S1)', () => {
  // #1555 (review of #1560, S1): the host's own ignore of the part request, here while an Eval holds it, says the host made it.
  const hostMadeIt = (s: Awaited<ReturnType<typeof requeuedAfterRelease>>): void => {
    const ignored = s.host.store.decisions.list().filter(d => d.kind === 'ignore' && d.triggerIds.includes(s.part))
    expect(ignored.filter(d => d.audit?.by === 'host')).toHaveLength(1)
    expect(ignored.flatMap(d => d.reason.map(r => r.code))).not.toContain('ignoredFromCard')
  }

  it('a pass decides it again, alone, and the message that shared its Eval reaches the router', async () => {
    const s = await requeuedAfterRelease('released-pass-')
    await s.settle()
    expect(s.waits(s.part)).toBe(false)
    expect(s.ignores(s.part)).toBe(2)
    hostMadeIt(s)
    const later = s.routerTexts().slice(s.cards)
    expect(later.some(t => t.includes('另一件事'))).toBe(true)
    expect(later.some(t => t.includes('[part '))).toBe(false)
  })

  it('the repeat call decides it again too, before any pass, as S2a says', async () => {
    const s = await requeuedAfterRelease('released-retry-')
    expect(s.splitRequest(s.host, s.split)).toMatchObject({ ok: false, code: 'part' })
    expect(s.waits(s.part)).toBe(false)
    expect(s.ignores(s.part)).toBe(2)
    hostMadeIt(s)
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

const TEXT5 = '[ops] 写一段道别语。请分成两项、由总工拆单分给两个成员：甲 列出三种中文道别语；乙 从中挑一种并说明理由。'
const parentOf = (s: { host: SuperagentHost }, trigger: string): string => s.host.store.tickets.list().find(t => t.origin.triggerId === trigger)!.id
const splitWarns = (s: { warns: string[] }, from: number): string[] => s.warns.slice(from).filter(w => w.includes('keeps a waiting part request'))
/** Two requests split, each cleanup released and its parts decided: two released journals, nothing waiting. */
async function twoReleased(prefix: string) {
  const s = await teamHost(prefix, [bot])
  s.receive('1', 'ctx-1')
  s.receive('5', 'ctx-5', 'direct-000000000005', TEXT5)
  await s.settle()
  expect(s.routeItem(s.host, { trigger_id: '1', kind: 'accept', title: 'Both', scope: 'Both', reason: 'requested', rules: ['deps'] })).toMatchObject({ ok: true })
  expect(s.routeItem(s.host, { trigger_id: '5', kind: 'accept', title: 'Bye', scope: 'Bye', reason: 'requested', rules: ['deps'] })).toMatchObject({ ok: true })
  expect(s.host.saveSettings({ bots: { a2a: [] } }, () => true)).toMatchObject({ ok: true })
  const split5 = { ...s.split, trigger_id: '5' }
  s.splitRequest(s.host, s.split)
  s.splitRequest(s.host, split5)
  await s.settle()
  expect(s.splitRequest(s.host, s.split)).toMatchObject({ code: 'part' })
  expect(s.splitRequest(s.host, split5)).toMatchObject({ code: 'part' })
  return s
}
/** How many times one pass over the released journals reads the thread table. */
function passReads(host: SuperagentHost): number {
  const threads = host.store.threads as unknown as { active: () => unknown[] }
  const active = threads.active
  let reads = 0
  threads.active = () => { reads += 1; return active() }
  try { (host as unknown as { settleReleasedParts: () => void }).settleReleasedParts() } finally { threads.active = active }
  return reads
}

describe('a released cleanup\'s part request queued again: the pass and the answers (review of #1547)', () => {
  it('a pass reads the thread table once however many released journals and part requests there are, and not at all without one (S1)', async () => {
    const none = await teamHost('released-none-', [bot])
    expect(passReads(none.host)).toBe(0)
    const s = await twoReleased('released-reads-')
    const parts = ['1', '5'].flatMap(trigger => s.cleanup(trigger)?.triggers ?? [])
    expect(parts.length).toBeGreaterThanOrEqual(2)
    expect(parts.some(part => s.waits(part))).toBe(false)
    expect(passReads(s.host)).toBe(1)
  })

  it('leaves a part request only queued to its Eval\'s start: a paused team\'s passes warn nothing, and the gate decides it once the team resumes (S2)', async () => {
    const s = await requeuedAfterRelease('released-paused-', undefined, { relist: false, other: false })
    expect(s.host.saveSettings({ paused: true }, () => true)).toMatchObject({ ok: true })
    const mark = s.warns.length
    for (let i = 0; i < 12; i++) s.host.pass()
    expect(s.waits(s.part)).toBe(true)
    expect(splitWarns(s, mark)).toEqual([])
    expect(s.host.saveSettings({ paused: false }, () => true)).toMatchObject({ ok: true })
    await s.settle()
    expect(s.waits(s.part)).toBe(false)
    expect(s.routerTexts().slice(s.cards).some(t => t.includes('[part '))).toBe(false)
  })

  it('a fault in the ignore keeps the journal and the Eval, the repeat call says the request runs as one ticket, and the first pass after settles it (N1, S3)', async () => {
    const s = await requeuedAfterRelease('released-fault-')
    const engine = s.host.engine as unknown as { ignoreRequest: (id: string, reason: string) => unknown }
    const real = engine.ignoreRequest.bind(engine)
    engine.ignoreRequest = () => { throw Error('synthetic ignore fault') }
    const mark = s.warns.length
    await s.settle(3)
    expect(s.waits(s.part)).toBe(true)
    expect(s.cleanup('1')).toBeDefined()
    expect(splitWarns(s, mark)).toHaveLength(3)
    expect(s.routerTexts().slice(s.cards)).toEqual([])
    const parent = parentOf(s, '1')
    const out = s.splitRequest(s.host, s.split) as Record<string, unknown>
    expect(out).toMatchObject({ ok: false, code: 'split-cleanup', ticket_id: parent })
    expect(String(out.error)).toContain('the request was accepted as one ticket (' + parent + ') instead')
    expect(String(out.error)).toContain('synthetic ignore fault')
    engine.ignoreRequest = real
    s.host.pass()
    expect(s.waits(s.part)).toBe(false)
    expect(s.ignores(s.part)).toBe(2)
  })

  it('a pass decides the part request of a later released journal, the earlier one having none waiting (N1, M4)', async () => {
    const s = await twoReleased('released-two-')
    const part = s.cleanup('5')!.triggers[0]!
    expect(s.host.saveSettings({ bots: { a2a: [bot] } }, () => true)).toMatchObject({ ok: true })
    expect(s.host.engine.reevaluate(part)).toBe(true)
    s.receive('2', 'ctx-5#part1', 'direct-000000000002', '[ops] 另一件事')
    const mark = s.routerTexts().length
    await s.settle()
    expect(s.waits(part)).toBe(false)
    expect(s.ignores(part)).toBe(2)
    const later = s.routerTexts().slice(mark)
    expect(later.some(t => t.includes('另一件事'))).toBe(true)
    expect(later.some(t => t.includes('[part '))).toBe(false)
  })

  it('retention keeps a journal one of whose part requests waits, its other part long settled (N1, M3)', async () => {
    const s = await teamHost('released-one-of-two-', [bot], 2)
    s.receive('1', 'ctx-1')
    await s.settle()
    expect(s.routeItem(s.host, { trigger_id: '1', kind: 'accept', title: 'Both', scope: 'Both', reason: 'requested', rules: ['deps'] })).toMatchObject({ ok: true })
    // The second part's accept fails: the first part is accepted (and the cleanup stops it), the second is ignored.
    const engine = s.host.engine as unknown as { decide: (id: string, outcome: { kind: string }) => unknown }
    const decide = engine.decide.bind(engine)
    let accepts = 0
    engine.decide = (id: string, outcome: { kind: string }) => {
      if (outcome.kind === 'accept' && String(id).startsWith('split-') && ++accepts === 2) throw Error('synthetic part failure')
      return decide(id, outcome)
    }
    expect(s.splitRequest(s.host, s.split)).toMatchObject({ ok: false, code: 'part' })
    engine.decide = decide
    expect(s.cleanup('1')?.released).toBe(true)
    const second = s.cleanup('1')!.triggers[1]!
    expect(s.host.engine.reevaluate(second)).toBe(true)
    s.receive('2', 'ctx-1#part2', 'direct-000000000002', '[ops] 另一件事')
    const parent = parentOf(s, '1')
    s.host.engine.stopTicket(parent, 'done by the owner')
    const tick = (s.host as unknown as { stateRetentionTick: () => void }).stateRetentionTick.bind(s.host)
    for (let i = 0; i < 4; i++) { s.time.now += 3 * 24 * 3_600_000; tick() }
    expect(s.host.store.tickets.get(parent)).toBeUndefined()
    expect(s.waits(second)).toBe(true)
    expect(s.cleanup('1')).toBeDefined()
  })

  it('the repeat call while an Eval holds the part request decides it alone, and the message that shared the Eval reaches the router (N1, C0)', async () => {
    const s = await requeuedAfterRelease('released-held-')
    s.host.engine.evaluateDue()
    expect(s.host.store.threads.get(s.partKey)?.evaluating?.triggerIds).toContain(s.part)
    expect(s.splitRequest(s.host, s.split)).toMatchObject({ ok: false, code: 'part' })
    expect(s.waits(s.part)).toBe(false)
    expect(s.ignores(s.part)).toBe(2)
    await s.settle()
    expect(s.routerTexts().slice(s.cards).some(t => t.includes('另一件事'))).toBe(true)
  })

  it('under an older Policy the repeat call queues it again, says so, and a pass then decides it (N1, C)', async () => {
    const s = await requeuedAfterRelease('released-older-')
    s.host.engine.evaluateDue()
    const thread = s.host.store.threads.get(s.partKey)!
    thread.evaluating = { ...thread.evaluating!, policyVersion: 'older-policy' }
    s.host.store.threads.save(thread)
    const parent = parentOf(s, '1')
    const first = s.splitRequest(s.host, s.split) as Record<string, unknown>
    expect(first).toMatchObject({ ok: false, code: 'split-cleanup', ticket_id: parent })
    expect(String(first.error)).toContain('the request was accepted as one ticket (' + parent + ') instead')
    s.host.pass()
    expect(s.waits(s.part)).toBe(false)
    expect(s.splitRequest(s.host, s.split)).toMatchObject({ ok: false, code: 'part' })
    await s.settle()
    const later = s.routerTexts().slice(s.cards)
    expect(later.some(t => t.includes('另一件事'))).toBe(true)
    expect(later.some(t => t.includes('[part '))).toBe(false)
  })
})
