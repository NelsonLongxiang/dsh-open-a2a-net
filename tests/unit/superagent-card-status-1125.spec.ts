// @vitest-environment node
/**
 * #1125: read-only decision card status lookup by card ID (`decided` option, `supersededBy`, `withdrawn`)
 * and automatic host stop-hand notes to holding executor seats when a team card is superseded, decided, or withdrawn.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ticketCardId, type DecisionSpec } from '../../src/superagent/host/decisions.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { routeItem, registerSuperagentTools } from '../../src/superagent/host/tools.ts'

const writeSpec = (): DecisionSpec => ({ level: 'P0', options: ['执行写入', '不做'], recommended: '执行写入' })

async function makeTeam(home = mkdtempSync(join(tmpdir(), 'sa-1125-card-status-'))) {
  const deliveries: Array<{ session: string; text: string }> = []
  const presetOf = (id: string) =>
    id === 'session-r' ? 'superagent-router'
      : id === 'session-o' ? 'superagent-observer'
        : 'superagent-member'
  const deps = {
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-o', 'session-m', 'session-m2'], remote: [] } : undefined,
    home,
    logger: { info: () => {}, warn: () => {} },
    presetOf,
    sessionLoaded: () => true,
    bootSettled: () => true,
    deliverToSession: (session: string, text: string) => { deliveries.push({ session, text }); return true },
    interval: () => () => {},
    memberTurn: () => ({ quiet: true, text: '' }),
    sessionName: (id: string) => id,
  }
  const h = new SuperagentHost(deps as never)
  if (h.settings.canvas !== 'team') {
    expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true, presetOf)).toMatchObject({ ok: true })
  }
  h.start()
  const openTicket = async (title: string, scope: string, requestText = title) => {
    const asked = h.request(requestText) as { triggerId: string }
    h.pass()
    const accepted = routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title, scope, reason: 'requested' } as never) as { ticket_id: string }
    const ticketId = accepted.ticket_id
    await vi.waitFor(() => { expect(h.executor.memberOfTicket(ticketId)).toBeDefined() })
    const holder = h.executor.memberOfTicket(ticketId)!.member
    return { ticketId, holder }
  }
  return { h, home, deliveries, openTicket }
}

describe('#1125 member read-only decision card status and stop-hand notices', () => {
  it('members read open -> decided (option + optionIndex) and withdrawn states by card_id, surviving host restart', async () => {
    const { h, home } = await makeTeam()
    let cardId = ''
    let withdrawnId = ''
    try {
      const raised = h.proposeDecision('router', 'session-r', '是否写入外部目标？', writeSpec(), '需要属主拍板')
      expect(raised).toMatchObject({ ok: true })
      cardId = String(raised.id)

      // Open state is readable by a member without mutating the card.
      expect(h.decisionCardStatus('session-m', cardId)).toMatchObject({
        ok: true,
        card: { id: cardId, source: 'router', level: 'P0', state: 'open', options: ['执行写入', '不做'] },
      })

      // Owner decides "不做" -> member reads exact decided option and optionIndex.
      expect(h.decide(cardId, 'choose', '不做')).toMatchObject({ ok: true })
      expect(h.decisionCardStatus('session-m', cardId)).toMatchObject({
        ok: true,
        card: {
          id: cardId,
          state: 'decided',
          decided: { by: 'owner', optionIndex: 1, option: '不做', text: '决定：不做' },
        },
      })

      // Withdrawn card status is also readable by card_id.
      const raisedW = h.proposeDecision('router', 'session-r', '是否执行备选写入？', writeSpec(), '备选')
      expect(raisedW).toMatchObject({ ok: true })
      withdrawnId = String(raisedW.id)
      expect(h.decide(withdrawnId, 'withdraw', undefined, '方向变更，撤回此卡')).toMatchObject({ ok: true, state: 'withdrawn' })
      expect(h.decisionCardStatus('session-m', withdrawnId)).toMatchObject({
        ok: true,
        card: { id: withdrawnId, state: 'withdrawn', withdrawn: { by: 'owner', reason: '方向变更，撤回此卡' } },
      })
    } finally {
      await h.stop()
    }

    // Durable across host restart.
    const reloaded = await makeTeam(home)
    try {
      expect(reloaded.h.decisionCardStatus('session-m', cardId)).toMatchObject({
        ok: true,
        card: { id: cardId, state: 'decided', decided: { by: 'owner', optionIndex: 1, option: '不做' } },
      })
      expect(reloaded.h.decisionCardStatus('session-m', withdrawnId)).toMatchObject({
        ok: true,
        card: { id: withdrawnId, state: 'withdrawn', withdrawn: { reason: '方向变更，撤回此卡' } },
      })
    } finally {
      await reloaded.h.stop()
    }
  })

  it('superseding card A with B closes A, blocks stale owner decisions, tracks multi-hop latestCardId, and preserves prior decided record', async () => {
    const { h, home } = await makeTeam()
    let cardA = ''
    let cardB = ''
    let cardC = ''
    let decidedThenSuperseded = ''
    let replacementD = ''
    try {
      cardA = String((h.proposeDecision('router', 'session-r', '写入方案 v1？', writeSpec(), 'v1 提案') as { id: string }).id)
      const bOut = h.proposeDecision('router', 'session-r', '写入方案 v2？', writeSpec(), 'v2 替换 v1', undefined, { supersedes: cardA })
      expect(bOut).toMatchObject({ ok: true, superseded: cardA })
      cardB = String(bOut.id)

      // Card A is no longer open; deciding stale card A is refused naming card B.
      expect(h.decisionCards().some(c => c.id === cardA)).toBe(false)
      expect(h.decisionCards().some(c => c.id === cardB)).toBe(true)
      expect(h.decide(cardA, 'choose', '执行写入')).toMatchObject({
        ok: false,
        code: 'stale',
        now: { state: 'superseded', supersededBy: { cardId: cardB, by: 'session-r' } },
      })

      // Member reads card A -> immediately sees supersededBy card B; card B carries supersedes card A.
      expect(h.decisionCardStatus('session-m', cardA)).toMatchObject({
        ok: true,
        card: { id: cardA, state: 'superseded', supersededBy: { cardId: cardB, by: 'session-r', reason: 'v2 替换 v1' } },
      })
      expect(h.decisionCardStatus('session-m', cardB)).toMatchObject({
        ok: true,
        card: { id: cardB, state: 'open', supersedes: cardA },
      })

      // Double-superseding card A is refused.
      expect(h.proposeDecision('router', 'session-r', '写入方案 v2b？', writeSpec(), '重复替换', undefined, { supersedes: cardA }))
        .toMatchObject({ ok: false, code: 'already-superseded' })

      // Multi-hop supersede B -> C surfaces latestCardId on A.
      const cOut = h.proposeDecision('router', 'session-r', '写入方案 v3？', writeSpec(), 'v3 替换 v2', undefined, { supersedes: cardB })
      expect(cOut).toMatchObject({ ok: true, superseded: cardB })
      cardC = String(cOut.id)
      expect(h.decisionCardStatus('session-m', cardA)).toMatchObject({
        ok: true,
        card: { id: cardA, state: 'superseded', supersededBy: { cardId: cardB }, latestCardId: cardC },
      })

      // Superseding an already-decided card keeps its decided record while elevating state to 'superseded'.
      decidedThenSuperseded = String((h.proposeDecision('router', 'session-r', '旧裁定卡？', writeSpec(), '初版') as { id: string }).id)
      expect(h.decide(decidedThenSuperseded, 'choose', '执行写入')).toMatchObject({ ok: true })
      const dOut = h.proposeDecision('router', 'session-r', '新裁定卡取代旧裁定？', writeSpec(), '原方案已作废', undefined, { supersedes: decidedThenSuperseded })
      expect(dOut).toMatchObject({ ok: true, superseded: decidedThenSuperseded })
      replacementD = String(dOut.id)
      expect(h.decisionCardStatus('session-m', decidedThenSuperseded)).toMatchObject({
        ok: true,
        card: {
          id: decidedThenSuperseded,
          state: 'superseded',
          supersededBy: { cardId: replacementD },
          decided: { by: 'owner', optionIndex: 0, option: '执行写入' },
        },
      })

      // Unknown supersede target and non-router/observer card target are refused.
      expect(h.proposeDecision('router', 'session-r', '无效替换？', writeSpec(), 'r', undefined, { supersedes: 'd-missing' }))
        .toMatchObject({ ok: false, code: 'unknown-card' })
      expect(h.proposeDecision('router', 'session-r', '无效工单关联？', writeSpec(), 'r', undefined, { relatedTicketId: 'no-such-ticket' }))
        .toMatchObject({ ok: false, code: 'ticket' })
    } finally {
      await h.stop()
    }

    // Superseded chain persists across restart.
    const reloaded = await makeTeam(home)
    try {
      expect(reloaded.h.decisionCardStatus('session-m', cardA)).toMatchObject({
        ok: true,
        card: { id: cardA, state: 'superseded', supersededBy: { cardId: cardB }, latestCardId: cardC },
      })
    } finally {
      await reloaded.h.stop()
    }
  })

  it('pushes stop-hand notes to holding executor seats on supersede, owner decision ("不做"), lineage decision, and withdraw without touching unrelated/ended tickets', async () => {
    const { h, deliveries, openTicket } = await makeTeam()
    try {
      // Card A cited only in ticket text (no explicit relatedTicketId).
      const cardA = String((h.proposeDecision('router', 'session-r', '按卡 A 执行写入？', writeSpec(), '初版写入') as { id: string }).id)
      const tA = await openTicket(`按 ${cardA} 执行写入`, `依据决策卡 ${cardA} 执行`, `请按 ${cardA} 处理`)
      const tUnrelated = await openTicket('无关的另一张单', '完全无关的范围', '无关任务')

      const beforeSupersede = deliveries.length
      const bOut = h.proposeDecision('router', 'session-r', '新卡 B 取代卡 A？', writeSpec(), '需求变更', undefined, { supersedes: cardA })
      expect(bOut).toMatchObject({ ok: true, superseded: cardA, notifiedTickets: [tA.ticketId] })
      const cardB = String(bOut.id)

      // Holding executor seat for tA immediately received a stop-hand delivery naming A and B; unrelated ticket got nothing.
      await vi.waitFor(() => {
        expect(deliveries.slice(beforeSupersede).some(d => d.session === tA.holder && d.text.includes('[决策卡停手注]') && d.text.includes(cardA) && d.text.includes(cardB))).toBe(true)
      })
      expect(deliveries.slice(beforeSupersede).some(d => d.session === tUnrelated.holder)).toBe(false)
      expect(h.store.tickets.get(tUnrelated.ticketId)!.inputs.some(i => i.kind === 'note' && i.text.includes(cardA))).toBe(false)

      // Deciding replacement card B as "不做" also notifies tA via supersedes lineage!
      // #1142: the member takes the last Input card in; only then does the next one go out.
      h.memberClaimed(tA.holder)
      const beforeDecideB = deliveries.length
      expect(h.decide(cardB, 'choose', '不做')).toMatchObject({ ok: true })
      await vi.waitFor(() => {
        expect(deliveries.slice(beforeDecideB).some(d => d.session === tA.holder && d.text.includes('[决策卡停手注]') && d.text.includes(cardB) && d.text.includes('不做'))).toBe(true)
      })
      expect(h.store.tickets.get(tA.ticketId)!.inputs.some(i => i.kind === 'note' && i.text.includes(cardB) && i.text.includes('不做'))).toBe(true)

      // Explicit relatedTicketId linkage notifies holder even when ticket text never mentions the card ID, including on withdraw.
      const cardE = String((h.proposeDecision('router', 'session-r', '针对无关单的新卡 E？', writeSpec(), '关联单', undefined, { relatedTicketId: tUnrelated.ticketId }) as { id: string }).id)
      const beforeWithdrawE = deliveries.length
      expect(h.decide(cardE, 'withdraw', undefined, '不再需要写入')).toMatchObject({ ok: true, state: 'withdrawn' })
      await vi.waitFor(() => {
        expect(deliveries.slice(beforeWithdrawE).some(d => d.session === tUnrelated.holder && d.text.includes('[决策卡停手注]') && d.text.includes(cardE) && d.text.includes('不再需要写入'))).toBe(true)
      })

      // Ended tickets never receive further stop-hand notices.
      const cardF = String((h.proposeDecision('router', 'session-r', '关联已结束单？', writeSpec(), '关联', undefined, { relatedTicketId: tUnrelated.ticketId }) as { id: string }).id)
      h.engine.stopTicket(tUnrelated.ticketId, 'ended before decision')
      h.pass()
      const inputsBefore = h.store.tickets.get(tUnrelated.ticketId)!.inputs.length
      const deliveriesBefore = deliveries.length
      expect(h.decide(cardF, 'choose', '不做')).toMatchObject({ ok: true })
      expect(h.store.tickets.get(tUnrelated.ticketId)!.inputs.length).toBe(inputsBefore)
      expect(deliveries.slice(deliveriesBefore).some(d => d.session === tUnrelated.holder && d.text.includes(cardF))).toBe(false)
    } finally {
      await h.stop()
    }
  })

  it('enforces least-privilege access control and wires a2a_ticket_read / superagent_read / superagent_decision_propose tools', async () => {
    const { h, openTicket } = await makeTeam()
    try {
      const tools = new Map<string, { execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<Record<string, unknown>> }>()
      registerSuperagentTools(
        { tools: { register: (t: { name: string; execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<Record<string, unknown>> }) => tools.set(t.name, t) } } as never,
        () => h,
      )
      const readTool = tools.get('a2a_ticket_read')!
      const routerRead = tools.get('superagent_read')!
      const routerPropose = tools.get('superagent_decision_propose')!

      // Router proposes card A via tool, then supersedes with card B via tool.
      const propA = await routerPropose.execute(
        { question: '工具提卡 A？', options: ['执行', '不做'], recommended: '执行', level: 'P0', reason: '需要确认' },
        { agent: { id: 'session-r' } },
      )
      expect(propA).toMatchObject({ ok: true })
      const cardA = String(propA.id)

      const propB = await routerPropose.execute(
        { question: '工具提卡 B？', options: ['执行', '不做'], recommended: '不做', level: 'P0', reason: 'A 已过期', supersedes: cardA },
        { agent: { id: 'session-r' } },
      )
      expect(propB).toMatchObject({ ok: true, superseded: cardA })
      const cardB = String(propB.id)

      // Member reads card A via a2a_ticket_read kind=card; router reads via superagent_read kind=card.
      expect(await readTool.execute({ kind: 'card', card_id: cardA }, { agent: { id: 'session-m' } })).toMatchObject({
        ok: true,
        card: { id: cardA, state: 'superseded', supersededBy: { cardId: cardB } },
      })
      expect(await routerRead.execute({ kind: 'card', card_id: cardB }, { agent: { id: 'session-r' } })).toMatchObject({
        ok: true,
        card: { id: cardB, state: 'open', supersedes: cardA },
      })

      // Missing card_id, unknown card, and outside session are refused.
      expect(await readTool.execute({ kind: 'card' }, { agent: { id: 'session-m' } })).toMatchObject({ ok: false, code: 'card_id' })
      expect(await readTool.execute({ kind: 'card', card_id: 'd-nope' }, { agent: { id: 'session-m' } })).toMatchObject({ ok: false, code: 'unknown-card' })
      expect(await readTool.execute({ kind: 'card', card_id: cardA }, { agent: { id: 'outsider' } })).toMatchObject({ ok: false, code: 'not-member' })

      // Ticket card isolation: a member can read its own ticket card, but NOT another member's ticket card.
      const t = await openTicket('成员提问单', '测试隔离')
      const otherMember = t.holder === 'session-m' ? 'session-m2' : 'session-m'
      h.report(t.holder, { state: 'waiting', summary: '待定', question: '选甲还是乙？', decision: { level: 'P1', options: ['甲', '乙'], recommended: '甲' } }, t.ticketId)
      const ticketCardIdValue = ticketCardId(t.ticketId, '选甲还是乙？')
      expect(await readTool.execute({ kind: 'card', card_id: ticketCardIdValue }, { agent: { id: t.holder } })).toMatchObject({
        ok: true,
        card: { id: ticketCardIdValue, source: 'ticket', state: 'open' },
      })
      expect(await readTool.execute({ kind: 'card', card_id: ticketCardIdValue }, { agent: { id: otherMember } })).toMatchObject({
        ok: false,
        code: 'not-yours',
      })
      // Observer & router can read it.
      expect(await readTool.execute({ kind: 'card', card_id: ticketCardIdValue }, { agent: { id: 'session-o' } })).toMatchObject({
        ok: true,
        card: { id: ticketCardIdValue, source: 'ticket' },
      })

      // Sensitive host-policy card (e.g., health card) is refused to regular members (not-yours) and cannot be superseded.
      const healthCard = h.decisions.propose({
        source: 'health',
        by: 'credential:session-m2',
        question: '私密凭据提醒',
        spec: { level: 'P1', options: ['知道了', '停止'], recommended: '知道了' },
        at: h.now(),
      })
      expect(healthCard).toMatchObject({ ok: true })
      const healthId = (healthCard as { ok: true; id: string }).id
      expect(await readTool.execute({ kind: 'card', card_id: healthId }, { agent: { id: 'session-m' } })).toMatchObject({
        ok: false,
        code: 'not-yours',
      })
      expect(await routerPropose.execute(
        { question: '试图取代健康卡？', options: ['甲', '乙'], recommended: '甲', level: 'P1', reason: 'bad', supersedes: healthId },
        { agent: { id: 'session-r' } },
      )).toMatchObject({ ok: false, code: 'cannot-supersede' })
    } finally {
      await h.stop()
    }
  })
})
