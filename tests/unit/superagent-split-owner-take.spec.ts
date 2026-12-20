// @vitest-environment node
/**
 * #1519: a split's part request is the host's copy of its parent's request, so the owner's take of an unlisted sender's
 * request on its `sender` card covers the parts: the split goes through, as it does for a listed sender. It covers the
 * request and the host's copies of it, nothing more: a listed sender's parts keep the list's basis, a later message on the
 * request's conversation or on a part's thread waits on a card of its own, and a part request is not judged again alone.
 */
import { cleanupBeforeTempDirs, mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { END_RECEIPT_GRACE_MS, SENDER_DECLINE, SENDER_TAKE, SENDER_TAKE_LIST, SuperagentHost } from '../../src/superagent/host/index.ts'

const ASKED = '请分成两项、由总工拆单分给两个成员'
const TEXT = '[ops] 写一段问候语。请分成两项、由总工拆单分给两个成员：甲 列出三种中文问候语；乙 从中挑一种并说明理由。'
const bot = 'market/0123456789abcdef'
const parts = [{ title: '甲：三种问候语', scope: '列出三种中文问候语' }, { title: '乙：挑一种', scope: '从中挑一种并说明理由' }]

/**
 * A host with a stubbed CLI that has one request, from a sender not on the team's list unless `listed`; `workbench` also
 * takes the owner's own requests; `keepDays` runs state retention.
 */
function mount(listed = false, workbench = false, keepDays?: number) {
  const time = { now: Date.parse('2026-11-11T17:00:00.000Z') }
  const home = mkdtempSync(join(tmpdir(), 'sa-split-owner-take-'))
  const host = new SuperagentHost({ canvasTeam: (team: string) => team === 'team' ? { local: ['session-r', 'session-a', 'session-b'], remote: [] } : undefined,
    home, ...(keepDays !== undefined ? { stateKeepDays: keepDays, stateDir: join(home, 'superagent') } : {}), logger: { info: () => {}, warn: () => {} },
    deliverToSession: () => true, interval: () => () => {}, homeUrl: () => 'http://127.0.0.1:1', now: () => new Date(time.now).toISOString(), sessionName: (id: string) => id,
    runCli: async (args: string[]) => args[0] === 'admission' ? JSON.stringify({ admitted: true, rule: 'cli-deposit' }) : '{}' } as never)
  cleanupBeforeTempDirs(() => host.stop())
  expect(host.saveSettings({ canvas: 'team', router: 'session-r', sources: { a2a: true, ...(workbench ? { workbench: true } : {}) }, acceptMode: 'auto', ...(listed ? { bots: { a2a: [bot] } } : {}), rules: [{ name: 'deps', text: 'Do what the market dispatches.' }] }, () => true)).toMatchObject({ ok: true })
  const receive = (id: string, task: string, text: string, context = `ctx-${id}`): void => {
    host.engine.receive({ id, source: 'a2a', threads: [{ source: 'a2a', id: context }], actor: { source: 'a2a', id: bot }, human: false, addressed: 'direct', at: new Date(time.now).toISOString(), text,
      channel: { source: 'a2a', thread: `a2a:${context}`, address: { caller: bot, task, context } }, meta: { proof: 'cli-identity', admission: 'cli-deposit', taskId: task } } as never)
  }
  receive('1', 'direct-000000000001', TEXT)
  const settle = async (): Promise<void> => { for (let i = 0; i < 8; i++) { host.pass(); await new Promise(resolve => setTimeout(resolve, 5)) } }
  const senderCards = () => host.decisionCards().filter(card => card.source === 'sender')
  // The second part's accept fails: the cleanup ignores its request and the request runs as one ticket (#1515).
  const failedSplit = async (trigger: string, rules?: string[]) => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    const engine = host.engine as unknown as { decide: (id: string, outcome: unknown) => unknown }
    const decide = engine.decide.bind(host.engine)
    let calls = 0
    engine.decide = (id: string, outcome: unknown) => { calls += 1; if (calls === 3) throw new Error('synthetic failure'); return decide(id, outcome) }
    try { return splitRequest(host, { trigger_id: trigger, title: 'Both', scope: 'Both', reason: 'requested', ...(rules !== undefined ? { rules } : {}), asked: ASKED, parts }) }
    finally { delete (engine as { decide?: unknown }).decide }
  }
  const ignoredPart = () => host.store.decisions.list().filter(d => d.kind === 'ignore').flatMap(d => d.triggerIds).find(id => id.startsWith('split-'))
  const waiting = (id: string) => host.store.threads.list().some(th => th.pending.includes(id) || th.evaluating?.triggerIds.includes(id) === true)
  /** What `reevaluate` answers for `part`, a part request of the split of `request`'s ticket (review of #1526, should-fix 1). */
  const partRefusal = (part: string, request: string) => `this message is the host's copy of request ${request}, made for one part of the split of ticket ${String(host.store.triggers.get(part)?.meta?.splitOf)}; `
    + 'a part is not judged on its own: its work is in that ticket, which runs as one ticket once the split\'s cleanup is confirmed'
  return { host, settle, senderCards, receive, time, failedSplit, ignoredPart, waiting, partRefusal }
}

describe('#1519 the owner\'s take of a request covers the parts of its split', () => {
  it.each([[SENDER_TAKE], [SENDER_TAKE_LIST]])('splits a request the owner took with 「%s」', async choice => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    const { host, settle, senderCards } = mount()
    await settle()
    const card = senderCards().find(c => c.by === '1')
    expect(card).toBeDefined()
    expect(host.decide(card!.id, 'choose', choice)).toMatchObject({ ok: true, taken: true })
    await settle()
    const out = splitRequest(host, { trigger_id: '1', title: 'Both', scope: 'Both', reason: 'requested', asked: ASKED, parts })
    expect(out).toMatchObject({ ok: true, ticket_id: expect.any(String) })
    const children = out.parts as string[]
    expect(children).toHaveLength(2)
    for (const id of children) expect(host.store.tickets.get(id)?.mandate.basis).toMatchObject({ via: 'listed', authority: 'owner-once' })
    await settle()
    // The owner is asked once, about the request: never about the host's own copies of it.
    expect(senderCards()).toEqual([])
    expect(host.store.decisions.list().filter(d => d.kind === 'ignore' && d.triggerIds.some(id => id.startsWith('split-')))).toEqual([])
  })

  it('takes only the request it was asked about: the sender\'s next message waits on a card of its own', async () => {
    const { host, settle, senderCards, receive } = mount()
    await settle()
    const card = senderCards().find(c => c.by === '1')
    expect(host.decide(card!.id, 'choose', SENDER_TAKE)).toMatchObject({ ok: true, taken: true })
    await settle()
    receive('2', 'direct-000000000002', '[ops] 再写一段问候语。')
    await settle()
    expect(senderCards().map(c => c.by)).toEqual(['2'])
  })
  it('leaves a listed sender\'s parts on the list and the rule: only a take is inherited as one', async () => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    const { host, settle, senderCards } = mount(true)
    await settle()
    expect(senderCards()).toEqual([])
    const out = splitRequest(host, { trigger_id: '1', title: 'Both', scope: 'Both', reason: 'requested', rules: ['deps'], asked: ASKED, parts })
    expect(out).toMatchObject({ ok: true })
    const children = out.parts as string[]
    expect(children).toHaveLength(2)
    for (const id of children) expect(host.store.tickets.get(id)?.mandate.basis).toMatchObject({ via: 'bot', rules: ['deps'] })
  })

  it('covers no later message once the request has ended, on its conversation or on a part\'s thread', async () => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    const { host, settle, senderCards, receive, time } = mount()
    await settle()
    const card = senderCards().find(c => c.by === '1')
    expect(host.decide(card!.id, 'choose', SENDER_TAKE)).toMatchObject({ ok: true, taken: true })
    await settle()
    const out = splitRequest(host, { trigger_id: '1', title: 'Both', scope: 'Both', reason: 'requested', asked: ASKED, parts })
    expect(out).toMatchObject({ ok: true })
    await settle()
    for (const child of out.parts as string[]) {
      const member = host.executor.list().find(b => b.ticketId === child)?.member
      expect(member).toBeDefined()
      expect(host.report(member!, { state: 'ready', summary: 'done' }, child)).toMatchObject({ ok: true })
      await settle()
      time.now += END_RECEIPT_GRACE_MS + 1_000
      await settle()
    }
    expect(host.store.tickets.get(out.ticket_id as string)?.ended?.outcome).toBe('completed')
    // A sender's message does not resume an ended ticket: the gate judges each one, and the take covers neither.
    receive('3', 'direct-000000000003', '[ops] 同一上下文里的新需求。', 'ctx-1')
    await settle()
    expect(senderCards().map(c => c.by)).toEqual(['3'])
    expect(host.decide(senderCards()[0]!.id, 'choose', SENDER_DECLINE)).toMatchObject({ ok: true, taken: false })
    await settle()
    receive('4', 'direct-000000000004', '[ops] 子单线程上的新需求。', 'ctx-1#part1')
    await settle()
    expect(senderCards().map(c => c.by)).toEqual(['4'])
  })

  it.each([['taken', false], ['listed', true]])('refuses to judge again, alone, a part request of a failed split (%s)', async (_name, listed) => {
    const { host, settle, senderCards, failedSplit, ignoredPart, waiting, partRefusal } = mount(listed)
    await settle()
    if (!listed) {
      const card = senderCards().find(c => c.by === '1')
      expect(host.decide(card!.id, 'choose', SENDER_TAKE)).toMatchObject({ ok: true, taken: true })
      await settle()
    }
    expect(await failedSplit('1', listed ? ['deps'] : undefined)).toMatchObject({ ok: false, code: 'part' })
    await settle()
    const part = ignoredPart()
    expect(part).toBeDefined()
    // Judged again alone, the part could be admitted as the request was and reach the router after the request ended. The
    // refusal says where the part's work is: judging the request again would do nothing, since it already started its ticket.
    expect(host.reevaluate(part!)).toEqual({ ok: false, code: 'splitPart', error: partRefusal(part!, '1') })
    await settle()
    expect(waiting(part!)).toBe(false)
  })

  /** The owner takes request 1 unless `listed`, and the router splits it: the split goes through. */
  const splitThrough = async (m: ReturnType<typeof mount>, listed: boolean) => {
    const { splitRequest } = await import('../../src/superagent/host/tools.ts')
    await m.settle()
    if (!listed) {
      const card = m.senderCards().find(c => c.by === '1')
      expect(m.host.decide(card!.id, 'choose', SENDER_TAKE)).toMatchObject({ ok: true, taken: true })
      await m.settle()
    }
    const out = splitRequest(m.host, { trigger_id: '1', title: 'Both', scope: 'Both', reason: 'requested', ...(listed ? { rules: ['deps'] } : {}), asked: ASKED, parts }) as { ok: boolean; ticket_id: string; parts: string[] }
    expect(out).toMatchObject({ ok: true })
    await m.settle()
    return { parent: out.ticket_id, own: out.parts[0]!, children: out.parts, part: m.host.store.tickets.get(out.parts[0]!)!.origin.triggerId }
  }

  it.each([['taken', false], ['listed', true]])('names the part\'s own ticket once the split went through (%s) (review of #1535, should-fix 2)', async (_name, listed) => {
    const m = mount(listed)
    const { parent, own, part } = await splitThrough(m, listed)
    expect(m.host.reevaluate(part)).toEqual({ ok: false, code: 'splitPart', error: `this message is the host's copy of request 1, made for one part of the split of ticket ${parent}; `
      + `a part is not judged on its own: its work is in its own ticket ${own}, one part of that ticket` })
    await m.settle()
    expect(m.waiting(part)).toBe(false)
  })

  it('names no request once the parent has left the team state, and the part\'s own ticket while it stays (review of #1535, should-fix 3)', async () => {
    const m = mount(false, false, 2)
    const { parent, own, children, part } = await splitThrough(m, false)
    for (const child of children) {
      const member = m.host.executor.list().find(b => b.ticketId === child)?.member
      expect(m.host.report(member!, { state: 'ready', summary: 'done' }, child)).toMatchObject({ ok: true })
      await m.settle()
      m.time.now += END_RECEIPT_GRACE_MS + 1_000
      await m.settle()
    }
    m.time.now += 3 * 24 * 60 * 60_000
    const tick = (m.host as unknown as { stateRetentionTick: () => void }).stateRetentionTick.bind(m.host)
    tick()
    expect(m.host.store.tickets.get(parent)).toBeUndefined()
    expect(m.host.reevaluate(part)).toEqual({ ok: false, code: 'splitPart', error: `this message is the host's copy of a request, made for one part of the split of ticket ${parent}; `
      + `a part is not judged on its own: its work is in its own ticket ${own}, one part of that ticket` })
    tick()
    expect(m.host.reevaluate(part)).toMatchObject({ ok: false, code: 'unknownTrigger' })
  })

  it('refuses it for a part of the owner\'s own workbench request too (review of #1526, should-fix 2a)', async () => {
    const { routeItem } = await import('../../src/superagent/host/tools.ts')
    const { host, settle, failedSplit, ignoredPart, waiting, partRefusal } = mount(false, true)
    const filed = host.request(TEXT) as { ok: boolean; triggerId: string }
    expect(filed).toMatchObject({ ok: true })
    await settle()
    expect(routeItem(host, { trigger_id: filed.triggerId, kind: 'accept', title: 'Both', scope: 'Both', reason: 'requested' })).toMatchObject({ ok: true })
    await settle()
    expect(await failedSplit(filed.triggerId)).toMatchObject({ ok: false, code: 'part' })
    await settle()
    const part = ignoredPart()
    expect(host.store.triggers.get(part!)?.source).toBe('workbench')
    expect(host.reevaluate(part!)).toEqual({ ok: false, code: 'splitPart', error: partRefusal(part!, filed.triggerId) })
    await settle()
    expect(waiting(part!)).toBe(false)
  })

  it('takes a part\'s sender card left by the code before #1522 without judging the part again (review of #1526, should-fix 2b)', async () => {
    const { host, settle, senderCards, failedSplit, ignoredPart, waiting, partRefusal } = mount()
    await settle()
    const card = senderCards().find(c => c.by === '1')
    expect(host.decide(card!.id, 'choose', SENDER_TAKE)).toMatchObject({ ok: true, taken: true })
    await settle()
    expect(await failedSplit('1')).toMatchObject({ ok: false, code: 'part' })
    await settle()
    const part = ignoredPart()!
    // Before #1522 the host raised this card about a refused part; an upgraded host still has it open.
    expect(host.senderHold(part)).toBe('hold')
    const partCard = senderCards().find(c => c.by === part)
    expect(partCard).toBeDefined()
    expect(host.decide(partCard!.id, 'choose', SENDER_TAKE)).toEqual({ ok: true, taken: true, note: partRefusal(part, '1') })
    await settle()
    expect(waiting(part)).toBe(false)
  })
})
