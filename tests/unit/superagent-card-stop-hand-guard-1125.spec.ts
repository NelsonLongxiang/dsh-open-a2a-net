// @vitest-environment node
/**
 * #1125 S2: Host stop-hand enforcement before a member's next tool call & on ready reports,
 * durable per-session acknowledgment across restarts, pruned-card expiration (no unbreakable lock),
 * cardNotices surfacing on a2a_ticket_read mine/ticket, decision-card supersede search in searchTeam,
 * auto-approve holder stop-hand notification parity, and real plugin apply() wiring.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { apply } from '../../src/index.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { CARD_NOTICE_EXEMPT_TOOLS, MEMBER_WORK_TOOLS, RoleTools } from '../../src/superagent/host/role-tools.ts'
import { routeItem, registerSuperagentTools } from '../../src/superagent/host/tools.ts'
import { DECIDED_KEEP_MS, type DecisionSpec } from '../../src/superagent/host/decisions.ts'

vi.setConfig({ testTimeout: 25_000 })

function writeSpec(over: Partial<DecisionSpec> = {}): DecisionSpec {
  return {
    options: ['执行写入', '不做'],
    recommended: '执行写入',
    level: 'P0',
    ...over,
  }
}

async function makeTeam(home = mkdtempSync(join(tmpdir(), 'sa-1125-s2-')), clockRef?: { nowMs: number }) {
  const deliveries: Array<{ session: string; text: string }> = []
  let seq = 0
  const clock = clockRef ?? { nowMs: Date.parse('2026-12-07T10:00:00.000Z') }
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
    now: () => new Date(clock.nowMs + (seq++) * 1000).toISOString(),
  } as never)
  if (h.settings.canvas !== 'team') {
    expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true, presetOf)).toMatchObject({ ok: true })
  }
  h.start()
  const openTicket = async (title: string, scope: string, triggerText: string, member?: string): Promise<{ ticketId: string; holder: string }> => {
    const asked = h.request(triggerText) as { triggerId: string }
    h.pass()
    const accepted = routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title, scope, reason: 'requested', ...(member !== undefined ? { member } : {}) } as never) as { ticket_id: string }
    const ticketId = accepted.ticket_id
    await vi.waitFor(() => {
      expect(h.executor.memberOfTicket(ticketId)).toBeDefined()
    })
    const holder = h.executor.memberOfTicket(ticketId)!.member
    return { ticketId, holder }
  }
  return { h, home, deliveries, clock, presetOf, openTicket }
}

describe('#1125 S2 host stop-hand guard, ready refusal, ticket view, team search, and auto-approve parity', () => {
  it('blocks a member and its subagents before their next execution tool call, persists ack across restart, and keeps unread live notices armed across restart', async () => {
    const { h, home, openTicket } = await makeTeam()
    try {
      const roleTools = new RoleTools({
        roleOf: id => h.toolRoleOf(id),
        haltedOf: id => h.haltedOf(id),
        cardNoticeOf: id => h.pendingCardNoticeOf(id),
        agentOf: id => id === 'session-m' ? { id: 'session-m' } : undefined,
        logger: { warn: () => {} },
      })

      const cardA = String((h.proposeDecision('router', 'session-r', '按卡 A 执行不可逆写入？', writeSpec(), '初版') as { id: string }).id)
      const tA = await openTicket(`按 ${cardA} 执行写入`, `依据 ${cardA}`, `请按 ${cardA} 执行写入`, 'session-m')

      // Before supersede, normal member tools pass the guard.
      expect(roleTools.guard('bash', { id: 'session-m' })).toBeUndefined()

      // Zero-copy read check (#1164): pendingCardNoticeOf uses tickets.forEach rather than cloning via tickets.where / tickets.list.
      const whereSpy = vi.spyOn(h.store.tickets, 'where')
      const listSpy = vi.spyOn(h.store.tickets, 'list')
      expect(h.pendingCardNoticeOf('session-m')).toBeUndefined()
      expect(whereSpy).not.toHaveBeenCalled()
      expect(listSpy).not.toHaveBeenCalled()
      whereSpy.mockRestore()
      listSpy.mockRestore()

      // Supersede card A with card B -> pre-tool-call guard immediately blocks non-exempt tools for member & subagent.
      const bOut = h.proposeDecision('router', 'session-r', '新卡 B 取代卡 A？', writeSpec(), 'v2 替换', undefined, { supersedes: cardA })
      expect(bOut).toMatchObject({ ok: true, superseded: cardA, notifiedTickets: [tA.ticketId] })
      const cardB = String(bOut.id)

      const refusedBash = roleTools.guard('bash', { id: 'session-m' })
      expect(refusedBash).toContain('[决策卡停手注]')
      expect(refusedBash).toContain(cardA)
      expect(refusedBash).toContain(cardB)
      expect(refusedBash).toContain('a2a_ticket_read kind=card')

      // Subagent descended from session-m also inherits the stop-hand guard.
      const refusedSub = roleTools.guard('write_file', { id: 'sub-1', session: { header: { parentSession: 'session-m' } } })
      expect(refusedSub).toContain('[决策卡停手注]')
      expect(refusedSub).toContain(cardB)

      // Exempt inspection / report / yield tools stay callable; execution tools remain refused.
      expect(roleTools.guard('a2a_ticket_read', { id: 'session-m' })).toBeUndefined()
      expect(roleTools.guard('a2a_ticket_report', { id: 'session-m' })).toBeUndefined()
      expect(roleTools.guard('a2a_ticket_ack', { id: 'session-m' })).toBeUndefined()
      expect(roleTools.guard('a2a_ticket_handback', { id: 'session-m' })).toBeUndefined()
      expect(roleTools.guard('a2a_whoami', { id: 'session-m' })).toBeUndefined()
      // #1274: the run_code transport passes (code-mode seats reach a2a_ticket_read only through it); each inner call is
      // judged on its own, so the read passes and an execution tool is still refused.
      expect(roleTools.guard('run_code', { id: 'session-m' })).toBeUndefined()
      expect(roleTools.guard('run_code', { id: 'sub-1', session: { header: { parentSession: 'session-m' } } })).toBeUndefined()
      for (const workTool of MEMBER_WORK_TOOLS) {
        expect(CARD_NOTICE_EXEMPT_TOOLS.has(workTool)).toBe(false)
        expect(roleTools.guard(workTool, { id: 'session-m' })).toContain('[决策卡停手注]')
      }

      // Reading card A via decisionCardStatus returns supersededBy: cardB and clears the supersede notice gate.
      expect(h.decisionCardStatus('session-m', cardA)).toMatchObject({
        ok: true,
        card: { id: cardA, state: 'superseded', supersededBy: { cardId: cardB } },
      })
      expect(roleTools.guard('bash', { id: 'session-m' })).toBeUndefined()

      // Owner now decides replacement card B as "不做" -> guard re-arms; re-reading card A MUST NOT clear card B's decision.
      expect(h.decide(cardB, 'choose', '不做')).toMatchObject({ ok: true })
      const refusedAfterDecide = roleTools.guard('bash', { id: 'session-m' })
      expect(refusedAfterDecide).toContain('[决策卡停手注]')
      expect(refusedAfterDecide).toContain(cardB)
      expect(refusedAfterDecide).toContain('不做')

      // Re-reading card A does NOT show card B's "不做" decision -> gate stays armed.
      h.decisionCardStatus('session-m', cardA)
      expect(roleTools.guard('bash', { id: 'session-m' })).toContain(cardB)

      // Reading card B shows decided: { option: '不做' } and persists acknowledgment on the ticket.
      expect(h.decisionCardStatus('session-m', cardB)).toMatchObject({
        ok: true,
        card: { id: cardB, state: 'decided', decided: { option: '不做' } },
      })
      expect(roleTools.guard('bash', { id: 'session-m' })).toBeUndefined()

      // Open a second ticket for session-n with an UNREAD decided card before restart.
      const cardUnread = String((h.proposeDecision('router', 'session-r', '未读卡 U？', writeSpec(), '待确认') as { id: string }).id)
      const tUnread = await openTicket(`按 ${cardUnread} 处理`, `依据 ${cardUnread}`, `按 ${cardUnread} 处理`, 'session-n')
      expect(h.decide(cardUnread, 'choose', '不做')).toMatchObject({ ok: true })
      expect(h.pendingCardNoticeOf('session-n')).toMatchObject({ ticketId: tUnread.ticketId, cardId: cardUnread })

      // Restart durability: already-acked notice on session-m stays cleared; unread live notice on session-n stays armed.
      await h.stop()
      const reloaded = await makeTeam(home)
      try {
        expect(reloaded.h.pendingCardNoticeOf('session-m')).toBeUndefined()
        expect(reloaded.h.pendingCardNoticeForTicket('session-m', tA.ticketId)).toBeUndefined()
        expect(reloaded.h.pendingCardNoticeOf('session-n')).toMatchObject({ ticketId: tUnread.ticketId, cardId: cardUnread })
      } finally {
        await reloaded.h.stop()
      }
    } finally {
      await h.stop()
    }
  })

  it('does not create an unbreakable lock when a notice card is pruned past DECIDED_KEEP_MS and the host restarts (both read and never-read cases)', async () => {
    const clock = { nowMs: Date.parse('2026-12-07T10:00:00.000Z') }
    const { h, home, openTicket } = await makeTeam(undefined, clock)
    try {
      // Case 1 (exact review 7482387298 scenario): member reads card X, then >30d passes, prune removes X, host restarts.
      const cardReadThenPruned = String((h.proposeDecision('router', 'session-r', '卡 X 过期清理？', writeSpec(), '旧卡') as { id: string }).id)
      const tX = await openTicket(`执行 ${cardReadThenPruned}`, `按 ${cardReadThenPruned}`, `按 ${cardReadThenPruned}`, 'session-m')
      expect(h.decide(cardReadThenPruned, 'choose', '执行写入')).toMatchObject({ ok: true })
      expect(h.decisionCardStatus('session-m', cardReadThenPruned)).toMatchObject({ ok: true })

      // Case 2 (never read before prune — also covers DECIDED_KEEP_MAX eviction & S1->S2 upgrade with historical notices).
      const cardUnreadThenPruned = String((h.proposeDecision('router', 'session-r', '卡 Y 未读即过期？', writeSpec(), '旧卡Y') as { id: string }).id)
      const tY = await openTicket(`执行 ${cardUnreadThenPruned}`, `按 ${cardUnreadThenPruned}`, `按 ${cardUnreadThenPruned}`, 'session-n')
      expect(h.decide(cardUnreadThenPruned, 'choose', '执行写入')).toMatchObject({ ok: true })
      expect(h.pendingCardNoticeOf('session-n')).toMatchObject({ ticketId: tY.ticketId, cardId: cardUnreadThenPruned })

      // Advance clock past DECIDED_KEEP_MS (31 days) and perform a book write so DecisionBook.prune() drops both decided cards.
      clock.nowMs += DECIDED_KEEP_MS + 24 * 3_600_000
      const freshCard = String((h.proposeDecision('router', 'session-r', '新卡触发清理？', writeSpec(), '触发 prune') as { id: string }).id)
      expect(freshCard).toBeTruthy()
      expect(h.decisionCardStatus('session-m', cardReadThenPruned)).toMatchObject({ ok: false, code: 'unknown-card' })
      expect(h.decisionCardStatus('session-n', cardUnreadThenPruned)).toMatchObject({ ok: false, code: 'unknown-card' })

      // Even before restart, pruned unread card Y must not lock session-n.
      expect(h.pendingCardNoticeOf('session-n')).toBeUndefined()
      expect(h.pendingCardNoticeForTicket('session-n', tY.ticketId)).toBeUndefined()

      // Restart host on same home -> neither session-m nor session-n is locked; bash and ready both succeed.
      await h.stop()
      const restarted = await makeTeam(home, clock)
      try {
        const roleTools = new RoleTools({
          roleOf: id => restarted.h.toolRoleOf(id),
          haltedOf: id => restarted.h.haltedOf(id),
          cardNoticeOf: id => restarted.h.pendingCardNoticeOf(id),
          agentOf: () => undefined,
          logger: { warn: () => {} },
        })
        expect(restarted.h.decisionCardStatus('session-m', cardReadThenPruned)).toMatchObject({ ok: false, code: 'unknown-card' })
        expect(restarted.h.decisionCardStatus('session-n', cardUnreadThenPruned)).toMatchObject({ ok: false, code: 'unknown-card' })
        expect(restarted.h.pendingCardNoticeOf('session-m')).toBeUndefined()
        expect(restarted.h.pendingCardNoticeOf('session-n')).toBeUndefined()
        expect(roleTools.guard('bash', { id: 'session-m' })).toBeUndefined()
        expect(roleTools.guard('bash', { id: 'session-n' })).toBeUndefined()
        expect(restarted.h.report('session-m', { state: 'ready', summary: '完成 X' }, tX.ticketId)).toMatchObject({ ok: true, ticketId: tX.ticketId })
        expect(restarted.h.report('session-n', { state: 'ready', summary: '完成 Y' }, tY.ticketId)).toMatchObject({ ok: true, ticketId: tY.ticketId })
      } finally {
        await restarted.h.stop()
      }
    } finally {
      await h.stop()
    }
  })

  it('blocks on withdrawn and owner-corrected notices, never blocks router/observer roles, and never acknowledges before permission passes', async () => {
    const clock = { nowMs: Date.parse('2026-12-07T10:00:00.000Z') }
    const { h, presetOf, openTicket } = await makeTeam(undefined, clock)
    try {
      expect(h.saveSettings({
        canvas: 'team',
        router: 'session-r',
        observerDecides: { maxLevel: 'P1', perHour: 10 },
      }, () => true, presetOf)).toMatchObject({ ok: true })
      clock.nowMs += 1_000

      const roleTools = new RoleTools({
        roleOf: id => h.toolRoleOf(id),
        haltedOf: id => h.haltedOf(id),
        cardNoticeOf: id => h.pendingCardNoticeOf(id),
        agentOf: () => undefined,
        logger: { warn: () => {} },
      })

      // 1. Withdrawn notice blocks bash & ready until inspected.
      const cardW = String((h.proposeDecision('router', 'session-r', '撤回测试卡？', writeSpec(), '待审') as { id: string }).id)
      const tW = await openTicket(`按 ${cardW} 执行`, `依据 ${cardW}`, `按 ${cardW} 执行`, 'session-m')
      expect(h.decide(cardW, 'withdraw', undefined, '需求取消')).toMatchObject({ ok: true, state: 'withdrawn' })
      expect(roleTools.guard('bash', { id: 'session-m' })).toContain(cardW)
      expect(h.report('session-m', { state: 'ready', summary: '盲报完成' }, tW.ticketId)).toMatchObject({ ok: false, code: 'card-notice-unread', cardId: cardW })
      expect(h.decisionCardStatus('session-m', cardW)).toMatchObject({ ok: true, card: { id: cardW, state: 'withdrawn' } })
      expect(roleTools.guard('bash', { id: 'session-m' })).toBeUndefined()

      // 2. Observer-decided then owner-corrected notice re-arms the stop-hand guard until inspected again.
      const cardC = String((h.proposeDecision('router', 'session-r', '更正测试卡？', { options: ['执行', '暂停'], recommended: '执行', level: 'P1' }, '需观察者裁') as { id: string }).id)
      const tC = await openTicket(`按 ${cardC} 处理`, `依据 ${cardC}`, `按 ${cardC} 处理`, 'session-n')
      const obsCards = (h.observerDecisionCards('session-o') as { cards: Array<{ cardId: string; generation?: string; eligible: boolean }> }).cards
      const obsRow = obsCards.find(c => c.cardId === cardC)!
      expect(obsRow).toMatchObject({ eligible: true, generation: expect.any(String) })
      expect(h.observerOrApproverDecide('session-o', cardC, obsRow.generation, 'o1', '先执行')).toMatchObject({ ok: true, state: 'applied' })
      // Member reads observer decision -> unblocked.
      expect(roleTools.guard('bash', { id: 'session-n' })).toContain(cardC)
      expect(h.decisionCardStatus('session-n', cardC)).toMatchObject({ ok: true, card: { id: cardC, state: 'decided' } })
      expect(roleTools.guard('bash', { id: 'session-n' })).toBeUndefined()
      // Owner corrects to o2 ("暂停") -> corrected stop-hand notice re-arms guard & ready refusal.
      expect(h.ownerObserverDecision(cardC, 'observer-correct', obsRow.generation, 'o2', '改为暂停')).toMatchObject({ ok: true, corrected: true })
      expect(roleTools.guard('bash', { id: 'session-n' })).toContain(cardC)
      expect(h.report('session-n', { state: 'ready', summary: '忽略更正' }, tC.ticketId)).toMatchObject({ ok: false, code: 'card-notice-unread', cardId: cardC })
      expect(h.decisionCardStatus('session-n', cardC)).toMatchObject({
        ok: true,
        card: { id: cardC, decided: { correction: { option: '暂停' } } },
      })
      expect(roleTools.guard('bash', { id: 'session-n' })).toBeUndefined()

      // 3. Role boundary: router & observer roles are NEVER blocked by RoleTools cardNoticeOf.
      const alwaysNoticeTools = new RoleTools({
        roleOf: id => h.toolRoleOf(id),
        cardNoticeOf: () => ({ ticketId: tW.ticketId, cardId: cardW, notice: '[决策卡停手注] synthetic' }),
        agentOf: () => undefined,
        logger: { warn: () => {} },
      })
      expect(alwaysNoticeTools.guard('superagent_status', { id: 'session-r' })).toBeUndefined()
      expect(alwaysNoticeTools.guard('bash', { id: 'session-o' })).toBeUndefined()
      expect(alwaysNoticeTools.guard('bash', { id: 'session-m' })).toContain('[决策卡停手注]')

      // 4. Permission boundary: a denied decisionCardStatus (not-yours) MUST NOT acknowledge any card notice.
      const asked = h.report('session-n', {
        state: 'blocked',
        summary: '需要确认私有参数',
        question: '确认私有参数？',
        decision: { options: ['A', 'B'], recommended: 'A', level: 'P0' },
      }, tC.ticketId)
      expect(asked).toMatchObject({ ok: true })
      const privateCard = (h as unknown as { decisions: { list(): Array<{ id: string; source: string; ticketId?: string }> } }).decisions
        .list()
        .find(c => c.source === 'ticket' && c.ticketId === tC.ticketId)!
      expect(privateCard).toBeDefined()
      // Inject a host card-notice on session-m's open ticket pointing at session-n's private ticket card.
      h.store.atomic(() => {
        const live = h.store.tickets.get(tW.ticketId)!
        live.inputs.push({ id: `card-notice:decided:${privateCard.id}:0:t`, kind: 'note', text: `[决策卡停手注] ${privateCard.id}`, at: h.now() })
        h.store.tickets.save(live)
      })
      expect(h.pendingCardNoticeOf('session-m')).toMatchObject({ ticketId: tW.ticketId, cardId: privateCard.id })
      // session-m is denied reading session-n's ticket card -> MUST return not-yours AND MUST NOT clear the notice!
      expect(h.decisionCardStatus('session-m', privateCard.id)).toMatchObject({ ok: false, code: 'not-yours' })
      expect(h.pendingCardNoticeOf('session-m')).toMatchObject({ ticketId: tW.ticketId, cardId: privateCard.id })
    } finally {
      await h.stop()
    }
  })

  it('refuses a2a_ticket_report state=ready while a stop-hand notice is unread, allows dropped/blocked, and allows ready once inspected', async () => {
    const { h, openTicket } = await makeTeam()
    try {
      const cardNo = String((h.proposeDecision('router', 'session-r', '是否写入表 A？', writeSpec(), '需属主裁定') as { id: string }).id)
      const tNo = await openTicket(`执行 ${cardNo}`, `按 ${cardNo} 写入`, `按 ${cardNo} 写入`, 'session-m')

      // Owner decides "不做" -> stop-hand notice lands on tNo.
      expect(h.decide(cardNo, 'choose', '不做')).toMatchObject({ ok: true })

      // Blindly reporting ready MUST be refused with code=card-notice-unread.
      const badReady = h.report('session-m', { state: 'ready', summary: '已写入表 A' }, tNo.ticketId)
      expect(badReady).toMatchObject({ ok: false, code: 'card-notice-unread', ticketId: tNo.ticketId, cardId: cardNo })

      // Reporting blocked (or dropped) immediately succeeds without needing ready bypass.
      const blocked = h.report('session-m', { state: 'blocked', summary: `收到 ${cardNo} 停手注（决为不做），停止写入` }, tNo.ticketId)
      expect(blocked).toMatchObject({ ok: true, ticketId: tNo.ticketId })

      // Positive control: on another ticket whose card is decided "执行写入", once member reads the card, ready succeeds.
      const cardYes = String((h.proposeDecision('router', 'session-r', '是否写入表 B？', writeSpec(), '需属主裁定') as { id: string }).id)
      const tYes = await openTicket(`执行 ${cardYes}`, `按 ${cardYes} 写入`, `按 ${cardYes} 写入`, 'session-n')
      expect(h.decide(cardYes, 'choose', '执行写入')).toMatchObject({ ok: true })

      // Refused before reading cardYes.
      expect(h.report('session-n', { state: 'ready', summary: '已写入表 B' }, tYes.ticketId)).toMatchObject({
        ok: false,
        code: 'card-notice-unread',
        cardId: cardYes,
      })

      // Allowed after reading cardYes.
      expect(h.decisionCardStatus('session-n', cardYes)).toMatchObject({
        ok: true,
        card: { id: cardYes, state: 'decided', decided: { option: '执行写入' } },
      })
      expect(h.report('session-n', { state: 'ready', summary: '已核对裁定并完成写入表 B' }, tYes.ticketId)).toMatchObject({
        ok: true,
        ticketId: tYes.ticketId,
      })
    } finally {
      await h.stop()
    }
  })

  it('surfaces cardNotices in a2a_ticket_read mine/ticket, indexes cards & supersede lineage in search(), and notifies holders on auto-approve', async () => {
    const clock = { nowMs: Date.parse('2026-12-07T10:00:00.000Z') }
    const { h, presetOf, openTicket } = await makeTeam(undefined, clock)
    try {
      const tools = new Map<string, { execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<Record<string, unknown>> }>()
      registerSuperagentTools(
        { tools: { register: (t: { name: string; execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<Record<string, unknown>> }) => tools.set(t.name, t) } } as never,
        () => h,
      )
      const readTool = tools.get('a2a_ticket_read')!

      const cardA = String((h.proposeDecision('router', 'session-r', '旧方案写入？', writeSpec(), '旧版') as { id: string }).id)
      const tA = await openTicket(`按 ${cardA} 处理`, `依据 ${cardA}`, `依据 ${cardA} 写入`, 'session-m')
      const tClean = await openTicket('干净工单', '无关任务', '普通任务', 'session-n')

      const bOut = h.proposeDecision('router', 'session-r', '新方案替换旧方案？', writeSpec(), '取代理由X', undefined, { supersedes: cardA })
      const cardB = String((bOut as { id: string }).id)

      // a2a_ticket_read kind=ticket & kind=mine include cardNotices on tA and omit it on tClean.
      const readA = await readTool.execute({ kind: 'ticket', ticket_id: tA.ticketId }, { agent: { id: 'session-m' } })
      expect(readA).toMatchObject({
        ok: true,
        ticket: {
          id: tA.ticketId,
          cardNotices: [expect.objectContaining({ id: `card-notice:superseded:${cardA}:${cardB}` })],
        },
      })
      const readMineM = await readTool.execute({ kind: 'mine' }, { agent: { id: 'session-m' } })
      expect((readMineM.tickets as Array<Record<string, unknown>>)[0]?.cardNotices).toHaveLength(1)

      const readClean = await readTool.execute({ kind: 'ticket', ticket_id: tClean.ticketId }, { agent: { id: 'session-n' } })
      expect((readClean.ticket as Record<string, unknown>).cardNotices).toBeUndefined()

      // Team search finds both cardA (with supersededBy: cardB) and cardB (with supersedes: cardA) by ID or supersede reason.
      const searchA = h.search(cardA)
      expect(searchA.ok).toBe(true)
      expect(searchA.results).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'card', id: cardA, state: 'superseded', supersededBy: cardB }),
        expect.objectContaining({ kind: 'card', id: cardB, state: 'open', supersedes: cardA }),
      ]))
      const searchReason = h.search('取代理由X')
      expect(searchReason.results).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'card', id: cardA, state: 'superseded', supersededBy: cardB }),
      ]))

      // Auto-approve parity: arming auto-approve on P2 router cards notifies holding open tickets when taken.
      const saved = h.saveSettings({
        autoApprove: { enabled: true, sources: ['router'], levels: ['P2'], afterMinutes: 15, perHour: 10 },
      }, () => true, presetOf)
      expect(saved).toMatchObject({ ok: true })
      const cardAuto = String((h.proposeDecision('router', 'session-r', '例行调整？', { options: ['暂缓', '执行'], recommended: '暂缓', level: 'P2' }, '低风险', undefined, { relatedTicketId: tClean.ticketId }) as { id: string }).id)
      // Advance clock past 15 minutes and run autoApproveCards().
      clock.nowMs += 20 * 60_000
      expect(h.autoApproveCards()).toBe(1)
      expect(h.pendingCardNoticeForTicket('session-n', tClean.ticketId)).toMatchObject({
        ticketId: tClean.ticketId,
        cardId: cardAuto,
      })
      expect(h.report('session-n', { state: 'ready', summary: '直接完成' }, tClean.ticketId)).toMatchObject({
        ok: false,
        code: 'card-notice-unread',
        cardId: cardAuto,
      })
    } finally {
      await h.stop()
    }
  })

  it('wires cardNoticeOf into RoleTools through production plugin apply() so unread card notices block bash until read via a2a_ticket_read', async () => {
    const routerId = 'session-rr112500001111'
    const memberId = 'session-mm112500002222'
    const routerAgent = { id: routerId, ctx: 'router-ctx', status: 'idle', inbox: { nextTurn: [], nextStep: [] } } as unknown as Agent
    const memberAgent = { id: memberId, ctx: 'member-ctx', status: 'idle', inbox: { nextTurn: [], nextStep: [] } } as unknown as Agent

    class FakeAgentsService extends Service {
      readonly list: Agent[] = [routerAgent, memberAgent]
      constructor(ctx: Context) { super(ctx, 'agents') }
      requireInitiator(): Agent { return memberAgent }
      roots(): Agent[] { return this.list }
      get(id: Agent['id']): Agent | undefined { return this.list.find(a => a.id === id) }
    }
    class FakeAgentPresets extends Service {
      constructor(ctx: Context) { super(ctx, 'agentPresets') }
      inspectCompositions(agentCtx: unknown): ReadonlyArray<{ id: string }> {
        return agentCtx === 'router-ctx' ? [{ id: 'superagent-router' }] : [{ id: 'superagent-member' }]
      }
    }
    class FakeWorkspaceRegistry extends Service {
      readonly archivedSessionIds: readonly string[] = []
      constructor(ctx: Context) { super(ctx, 'workspaceRegistry') }
    }
    class FakeWebServer extends Service {
      constructor(ctx: Context) { super(ctx, 'webServer') }
      register(): () => void { return () => {} }
    }

    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(FakeAgentsService)
    await ctx.plugin(FakeAgentPresets)
    await ctx.plugin(FakeWorkspaceRegistry)
    await ctx.plugin(FakeWebServer)

    const bashRan = vi.fn(() => 'ran')
    ctx.tools.register(defineTool({
      name: 'bash',
      description: 'test bash tool',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => String(value) },
      execute: async () => bashRan(),
    }))

    const home = mkdtempSync(join(tmpdir(), 'sa-1125-apply-wire-'))
    const cardId = 'd-1125wire'
    const ticketId = 'tk-1125-wire'
    const nowIso = new Date().toISOString()
    mkdirSync(join(home, 'a2a', 'superagent'), { recursive: true })
    writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: [routerId, memberId] }), 'utf8')
    writeFileSync(join(home, 'a2a', 'canvas.json'), JSON.stringify({ teams: [{ name: 'wire-1125', members: [routerId, memberId] }] }), 'utf8')
    writeFileSync(join(home, 'a2a', 'superagent', 'settings.json'), JSON.stringify({
      canvas: 'wire-1125',
      router: routerId,
    }), 'utf8')
    writeFileSync(join(home, 'a2a', 'superagent', 'decisions.json'), JSON.stringify([{
      id: cardId,
      source: 'router',
      by: routerId,
      question: '按接线测试执行写入？',
      options: ['执行写入', '不做'],
      recommended: '执行写入',
      level: 'P0',
      at: nowIso,
      decided: { at: nowIso, text: '决定：不做', option: 1 },
    }]), 'utf8')
    writeFileSync(join(home, 'a2a', 'superagent', 'state.json'), JSON.stringify({
      v: 1,
      triggers: [],
      dispositions: [],
      threads: [],
      tickets: [{
        id: ticketId,
        title: `执行 ${cardId}`,
        decisionId: 'dec-wire-1125',
        mandate: { goal: `按 ${cardId} 写入`, scope: [], constraints: [], doneWhen: [] },
        channels: [],
        assignments: [{ id: 'asg-wire-1125', state: 'running', at: nowIso }],
        inputs: [{
          id: `card-notice:decided:${cardId}:1:${nowIso}`,
          kind: 'note',
          author: 'host',
          text: `[决策卡停手注] 卡 ${cardId} 已由属主决为「不做」，停止执行。`,
          at: nowIso,
        }],
        undelivered: [],
        createdAt: nowIso,
        updatedAt: nowIso,
        origin: { triggerId: 'tr-wire-1125', triggerIds: ['tr-wire-1125'] },
      }],
      decisions: [],
      outbox: [],
    }), 'utf8')
    writeFileSync(join(home, 'a2a', 'superagent', 'executor.json'), JSON.stringify({
      bindings: [{ member: memberId, ticketId, assignmentId: 'asg-wire-1125', at: nowIso }],
      parked: [],
      repos: {},
      ticketMembers: { [ticketId]: { member: memberId, named: true } },
    }), 'utf8')

    const fork = await ctx.plugin({
      name: 'a2a-wire-1125',
      inject: ['tools', 'systemPrompt', 'timer', 'agents', 'agentPresets', 'workspaceRegistry', 'webServer'],
      apply,
    }, {
      dshHome: home,
      session: 'wire-1125-node',
      team: 'wire-1125-node',
      sessionNodes: true,
      superagent: true,
      apiKey: 'wire-test-key',
      peers: [],
      delegates: [],
      cardTtlMs: 172_800_000,
    })
    ctx.emit('agent/created', { agent: routerAgent })
    ctx.emit('agent/created', { agent: memberAgent })

    try {
      const runTool = (name: string, args: Record<string, unknown>) =>
        ctx.tools.execute({ callId: `call-${name}` as never, name, arguments: args, agent: memberAgent, signal: new AbortController().signal })
      const refused = await runTool('bash', {})
      expect(bashRan).not.toHaveBeenCalled()
      expect(refused.isError).toBe(true)
      expect(JSON.stringify(refused)).toContain('[决策卡停手注]')
      expect(JSON.stringify(refused)).toContain(cardId)

      const readRes = await runTool('a2a_ticket_read', { kind: 'card', card_id: cardId })
      expect(readRes.isError).toBeFalsy()
      expect(readRes.value).toMatchObject({ ok: true, card: { id: cardId, state: 'decided' } })

      const allowed = await runTool('bash', {})
      expect(allowed.isError).toBeFalsy()
      expect(bashRan).toHaveBeenCalledTimes(1)
    } finally {
      fork.dispose()
    }
  })
})
