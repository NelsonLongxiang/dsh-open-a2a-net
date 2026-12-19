// @vitest-environment node
/**
 * #1125 S3: Structured decision_cards binding on superagent_route (accept/attach) and superagent_split (parts),
 * prose-free stop-hand delivery & supersede-chain traversal, assignment card / ticket read surfacing,
 * restart durability & ended-ticket pruning, validation refusals, and skill reference documentation.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { CARD_NOTICE_EXEMPT_TOOLS, RoleTools } from '../../src/superagent/host/role-tools.ts'
import { registerSuperagentTools, routeItem, splitRequest } from '../../src/superagent/host/tools.ts'
import type { DecisionSpec } from '../../src/superagent/host/decisions.ts'

vi.setConfig({ testTimeout: 25_000 })

function writeSpec(over: Partial<DecisionSpec> = {}): DecisionSpec {
  return {
    options: ['执行写入', '不做'],
    recommended: '执行写入',
    level: 'P0',
    ...over,
  }
}

async function makeTeam(home = mkdtempSync(join(tmpdir(), 'sa-1125-s3-'))) {
  const deliveries: Array<{ session: string; text: string }> = []
  let seq = 0
  const baseMs = Date.parse('2026-12-07T18:00:00.000Z')
  const presetOf = (id: string) =>
    id === 'session-r' ? 'superagent-router'
      : id === 'session-o' ? 'superagent-observer'
        : 'superagent-member'
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-o', 'session-m', 'session-n'], remote: [] } : undefined,
    home,
    logger: { info: () => {}, warn: () => {} },
    presetOf,
    sessionLoaded: () => true,
    bootSettled: () => true,
    deliverToSession: (session: string, text: string) => { deliveries.push({ session, text }); return true },
    interval: () => () => {},
    memberTurn: () => ({ quiet: true, text: '' }),
    sessionName: (id: string) => id,
    now: () => new Date(baseMs + (seq++) * 1000).toISOString(),
  } as never)
  if (h.settings.canvas !== 'team') {
    expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true, presetOf)).toMatchObject({ ok: true })
  }
  h.start()

  const tools = new Map<string, { execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<Record<string, unknown>> }>()
  registerSuperagentTools(
    { tools: { register: (t: { name: string; execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<Record<string, unknown>> }) => tools.set(t.name, t) } } as never,
    () => h,
  )
  const callTool = async (name: string, sessionId: string, args: Record<string, unknown>) => {
    const tool = tools.get(name)!
    return await tool.execute(args, { agent: { id: sessionId } })
  }

  return { h, home, deliveries, callTool }
}

describe('#1125 S3: structured decision_cards binding, prose-free stop-hand scenarios, and skill docs', () => {
  it('delivers stop-hand guard and ready refusal on prose-free tickets bound via decision_cards (Scenarios A & B) while an unbound prose-free control stays untouched', async () => {
    const { h, deliveries, callTool } = await makeTeam()
    try {
      const roleTools = new RoleTools({
        roleOf: id => h.toolRoleOf(id),
        haltedOf: id => h.haltedOf(id),
        cardNoticeOf: id => h.pendingCardNoticeOf(id),
        agentOf: id => id === 'session-m' ? { id: 'session-m' } : undefined,
        logger: { warn: () => {} },
      })

      const cardA = String((h.proposeDecision('router', 'session-r', '是否允许按初版方案执行写入？', writeSpec(), '初版裁定') as { id: string }).id)

      // Prose-free ticket bound ONLY via structured decision_cards: [cardA] (zero card ID in title/scope/trigger).
      const reqBound = h.request('按属主裁定执行写入操作') as { triggerId: string }
      h.pass()
      const acceptedBound = routeItem(h, {
        trigger_id: reqBound.triggerId,
        kind: 'accept',
        title: '按裁定执行写入',
        scope: '依据当前团队裁定落实写入',
        reason: '已排入执行',
        member: 'session-m',
        decision_cards: [cardA],
      })
      expect(acceptedBound).toMatchObject({ ok: true, decision_cards: [cardA] })
      const boundTicketId = String(acceptedBound.ticket_id)

      // Control ticket with identical prose-free text and NO decision_cards.
      const reqCtrl = h.request('按属主裁定执行另一项写入') as { triggerId: string }
      h.pass()
      const acceptedCtrl = routeItem(h, {
        trigger_id: reqCtrl.triggerId,
        kind: 'accept',
        title: '按裁定执行另一项写入',
        scope: '无结构化卡绑定的对照工单',
        reason: '对照',
        member: 'session-n',
      })
      expect(acceptedCtrl.ok).toBe(true)
      expect(acceptedCtrl.decision_cards).toBeUndefined()
      const ctrlTicketId = String(acceptedCtrl.ticket_id)

      await vi.waitFor(() => {
        expect(deliveries.some(d => d.session === 'session-m' && d.text.includes(boundTicketId))).toBe(true)
        expect(deliveries.some(d => d.session === 'session-n' && d.text.includes(ctrlTicketId))).toBe(true)
      })

      // Assignment card surfaces bound decision_cards; control card omits that line.
      const boundCard = deliveries.find(d => d.session === 'session-m' && d.text.includes(boundTicketId))!.text
      const ctrlCard = deliveries.find(d => d.session === 'session-n' && d.text.includes(ctrlTicketId))!.text
      expect(boundCard).toContain(`decision cards: ${cardA}`)
      expect(ctrlCard).not.toContain('decision cards:')

      // a2a_ticket_read (mine / ticket) and superagent_read (ticket) surface decisionCards when non-empty.
      const mineBound = await callTool('a2a_ticket_read', 'session-m', { kind: 'mine' })
      expect((mineBound.tickets as Array<Record<string, unknown>>)[0]).toMatchObject({ id: boundTicketId, decisionCards: [cardA] })
      const mineCtrl = await callTool('a2a_ticket_read', 'session-n', { kind: 'mine' })
      expect((mineCtrl.tickets as Array<Record<string, unknown>>)[0]?.decisionCards).toBeUndefined()
      const routerRead = await callTool('superagent_read', 'session-r', { kind: 'ticket', ticket_id: boundTicketId })
      expect(routerRead.decisionCards).toEqual([cardA])

      // Scenario A: Card A superseded by Card B -> structured-bound prose-free ticket gets stop-hand notice & tool guard; control does NOT.
      const bOut = h.proposeDecision('router', 'session-r', '新卡 B 取代卡 A？', writeSpec(), '方案变更', undefined, { supersedes: cardA })
      expect(bOut).toMatchObject({ ok: true, superseded: cardA, notifiedTickets: [boundTicketId] })
      const cardB = String(bOut.id)

      expect(roleTools.guard('bash', { id: 'session-m' })).toContain('[决策卡停手注]')
      expect(roleTools.guard('bash', { id: 'session-m' })).toContain(cardB)
      expect(roleTools.guard('bash', { id: 'session-n' })).toBeUndefined()

      // Reading card A via a2a_ticket_read kind=card returns supersededBy: cardB and unlocks the guard.
      const readA = await callTool('a2a_ticket_read', 'session-m', { kind: 'card', card_id: cardA })
      expect(readA).toMatchObject({ ok: true, card: { id: cardA, state: 'superseded', supersededBy: { cardId: cardB } } })
      expect(roleTools.guard('bash', { id: 'session-m' })).toBeUndefined()

      // Scenario B: Owner decides replacement card B as "不做" -> ancestor-bound ticket receives stop-hand notice via supersedes lineage!
      expect(h.decide(cardB, 'choose', '不做')).toMatchObject({ ok: true })
      expect(h.pendingCardNoticeForTicket('session-m', boundTicketId)).toMatchObject({ cardId: cardB })
      expect(h.pendingCardNoticeForTicket('session-n', ctrlTicketId)).toBeUndefined()

      // Ready report is refused with card-notice-unread while dropped succeeds without unblocking execution.
      const refusedReady = await callTool('a2a_ticket_report', 'session-m', {
        ticket_id: boundTicketId,
        state: 'ready',
        summary: '尝试按旧方案报完成',
      })
      expect(refusedReady).toMatchObject({ ok: false, code: 'card-notice-unread', cardId: cardB })
      expect(String(refusedReady.error)).toContain('不做')

      const dropped = await callTool('a2a_ticket_report', 'session-m', {
        ticket_id: boundTicketId,
        state: 'dropped',
        summary: '已收到卡 B 裁定不做，停止写入并弃单',
      })
      expect(dropped).toMatchObject({ ok: true })
    } finally {
      await h.stop()
    }
  })

  it('persists decision_cards across host restart and prunes them from executor.json once the ticket ends', async () => {
    const { h, home } = await makeTeam()
    let ticketId = ''
    let cardId = ''
    try {
      cardId = String((h.proposeDecision('router', 'session-r', '重启持久测试卡？', writeSpec(), '测试') as { id: string }).id)
      const req = h.request('无卡号正文请求') as { triggerId: string }
      h.pass()
      const accepted = routeItem(h, {
        trigger_id: req.triggerId,
        kind: 'accept',
        title: '无卡号工单',
        scope: '纯结构化绑定',
        reason: 'ok',
        member: 'session-m',
        decision_cards: [cardId],
      })
      expect(accepted.ok).toBe(true)
      ticketId = String(accepted.ticket_id)
      await vi.waitFor(() => { expect(h.executor.memberOfTicket(ticketId)?.member).toBe('session-m') })
    } finally {
      await h.stop()
    }

    // Reload on the same home: binding survives restart and still drives stop-hand notice.
    const reloaded = await makeTeam(home)
    try {
      expect(reloaded.h.executor.decisionCardsOfTicket(ticketId)).toEqual([cardId])
      expect(reloaded.h.decide(cardId, 'choose', '不做')).toMatchObject({ ok: true })
      expect(reloaded.h.pendingCardNoticeForTicket('session-m', ticketId)).toMatchObject({ cardId })

      // End the ticket -> executor.json prunes ticketCards entry.
      const dropped = await reloaded.callTool('a2a_ticket_report', 'session-m', {
        ticket_id: ticketId,
        state: 'dropped',
        summary: '裁定不做，弃单收口',
      })
      expect(dropped).toMatchObject({ ok: true })
      expect(reloaded.h.executor.decisionCardsOfTicket(ticketId)).toEqual([])
      const rawExecutor = JSON.parse(readFileSync(join(home, 'superagent', 'executor.json'), 'utf8')) as { ticketCards?: Record<string, string[]> }
      expect(rawExecutor.ticketCards?.[ticketId]).toBeUndefined()
    } finally {
      await reloaded.h.stop()
    }
  })

  it('supports decision_cards on attach and superagent_split parts, and refuses invalid or non-team decision_cards atomically', async () => {
    const { h } = await makeTeam()
    try {
      const card1 = String((h.proposeDecision('router', 'session-r', '团队卡 1？', writeSpec(), 'r1') as { id: string }).id)
      const card2 = String((h.proposeDecision('observer', 'session-o', '团队卡 2？', writeSpec(), 'r2') as { id: string }).id)

      // Accept without decision_cards, then attach with decision_cards -> binds structurally.
      const req1 = h.request('第一条无卡号请求') as { triggerId: string }
      h.pass()
      const acc = routeItem(h, { trigger_id: req1.triggerId, kind: 'accept', title: '初始工单', scope: '工作', reason: 'ok', member: 'session-m' })
      expect(acc.ok).toBe(true)
      const t1 = String(acc.ticket_id)
      await vi.waitFor(() => { expect(h.executor.memberOfTicket(t1)?.member).toBe('session-m') })

      const follow = h.request('补充材料') as { triggerId: string }
      h.pass()
      const attached = routeItem(h, { trigger_id: follow.triggerId, kind: 'attach', ticket_id: t1, decision_cards: [card1] })
      expect(attached).toMatchObject({ ok: true, ticket_id: t1, decision_cards: [card1] })
      expect(h.decide(card1, 'choose', '不做')).toMatchObject({ ok: true })
      expect(h.pendingCardNoticeForTicket('session-m', t1)).toMatchObject({ cardId: card1 })

      // Validation refusals: non-accept/attach, empty array, >16 items, blank item, unknown card, ticket-sourced card.
      const reqBad = h.request('校验失败请求') as { triggerId: string }
      h.pass()
      expect(routeItem(h, { trigger_id: reqBad.triggerId, kind: 'ignore', reason: 'no', decision_cards: [card2] })).toMatchObject({ ok: false, code: 'decision_cards' })
      expect(routeItem(h, { trigger_id: reqBad.triggerId, kind: 'accept', title: 't', scope: 's', reason: 'r', decision_cards: [] })).toMatchObject({ ok: false, code: 'decision_cards' })
      expect(routeItem(h, { trigger_id: reqBad.triggerId, kind: 'accept', title: 't', scope: 's', reason: 'r', decision_cards: Array.from({ length: 17 }, () => card2) })).toMatchObject({ ok: false, code: 'decision_cards' })
      expect(routeItem(h, { trigger_id: reqBad.triggerId, kind: 'accept', title: 't', scope: 's', reason: 'r', decision_cards: ['   '] })).toMatchObject({ ok: false, code: 'decision_cards' })
      expect(routeItem(h, { trigger_id: reqBad.triggerId, kind: 'accept', title: 't', scope: 's', reason: 'r', decision_cards: ['nonexistent-card'] })).toMatchObject({ ok: false, code: 'decision_cards' })

      // A member-raised ticket question card (source: 'ticket') must be refused by decision_cards.
      expect(h.report('session-m', {
        state: 'blocked',
        summary: '需要属主确认工单私有问题',
        question: '工单私有问题？',
        decision: { options: ['A', 'B'], recommended: 'A', level: 'P1' },
      }, t1)).toMatchObject({ ok: true })
      const ticketCard = h.decisions.list().find(c => c.source === 'ticket' && c.ticketId === t1)!
      expect(ticketCard).toBeDefined()
      expect(routeItem(h, { trigger_id: reqBad.triggerId, kind: 'accept', title: 't', scope: 's', reason: 'r', decision_cards: [ticketCard.id] })).toMatchObject({ ok: false, code: 'decision_cards' })

      // superagent_split: invalid decision_cards on part 2 refuses atomically without accepting the parent trigger.
      const reqSplit = h.request('请拆成两片分别处理：第一片和第二片') as { triggerId: string }
      h.pass()
      const badSplit = splitRequest(h, {
        trigger_id: reqSplit.triggerId,
        title: '拆分任务',
        scope: '总范围',
        reason: 'split',
        asked: '请拆成两片分别处理',
        parts: [
          { title: '第一片', scope: 's1', member: 'session-m', decision_cards: [card2] },
          { title: '第二片', scope: 's2', member: 'session-n', decision_cards: ['missing-card'] },
        ],
      })
      expect(badSplit).toMatchObject({ ok: false, code: 'decision_cards' })
      expect(h.engine.candidate(reqSplit.triggerId)).toBeDefined()

      // Valid split binds per-part decision_cards cleanly.
      const goodSplit = splitRequest(h, {
        trigger_id: reqSplit.triggerId,
        title: '拆分任务',
        scope: '总范围',
        reason: 'split',
        asked: '请拆成两片分别处理',
        parts: [
          { title: '第一片', scope: 's1', member: 'session-m', decision_cards: [card2] },
          { title: '第二片', scope: 's2', member: 'session-n' },
        ],
      })
      expect(goodSplit.ok).toBe(true)
      const [child1, child2] = goodSplit.parts as string[]
      expect(h.executor.decisionCardsOfTicket(child1!)).toEqual([card2])
      expect(h.executor.decisionCardsOfTicket(child2!)).toEqual([])
      expect(h.decide(card2, 'choose', '不做')).toMatchObject({ ok: true })
      expect(h.store.tickets.get(child1!)?.inputs.some(i => i.id.startsWith(`card-notice:decided:${card2}:`))).toBe(true)
      expect(h.store.tickets.get(child2!)?.inputs.some(i => i.id.startsWith(`card-notice:decided:${card2}:`))).toBe(false)
    } finally {
      await h.stop()
    }
  })

  it('documents kind=card, decision_cards, stop-hand guard, exempt tools, and card-notice-unread in skill reference superagent.md', () => {
    const doc = readFileSync(resolve(process.cwd(), 'src/skill/references/superagent.md'), 'utf8')
    expect(doc).toContain('kind=card')
    expect(doc).toContain('decision_cards')
    expect(doc).toContain('card-notice-unread')
    expect(doc).toContain('cardNotices')
    for (const tool of CARD_NOTICE_EXEMPT_TOOLS) {
      expect(doc).toContain(tool)
    }
  })
})
