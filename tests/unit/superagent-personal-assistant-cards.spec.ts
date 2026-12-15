// @vitest-environment node
/**
 * #971 (with workbench-market#1107): personal-assistant formal confirmation-card proposal (`a2a_assistant_decision_propose`),
 * default-off `TeamSettings.assistantCardPropose` gate, `source: 'assistant'` parity with `decisionPush` (`proposer_kind: 'assistant'`
 * + stable `seat_id`) for market `sameAsShown`, direct receipt delivery back to the assistant session without entering team
 * ticket dispatch, and isolation from `autoApprove` / `observerDecides` / non-assistant roles.
 */
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { mkdtempSync, cleanupBeforeTempDirs } from '../temp-dirs.ts'
import { DECISION_CARD_HEADER, PUSH_SEAT_ID } from '../../src/superagent/host/decision-push.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { touchesRules } from '../../src/superagent/host/owner-proof.ts'
import { ASSISTANT_DECISION_PROPOSE_TOOL, RoleTools, grantableTool, roleToolRefusal, type RoleAgent } from '../../src/superagent/host/role-tools.ts'
import { registerSuperagentTools } from '../../src/superagent/host/tools.ts'

const T0 = Date.parse('2026-12-15T02:00:00.000Z')
const ROUTER = 'session-router'
const MEMBER = 'session-member'
const OBSERVER = 'session-observer'
const ASSISTANT = 'session-pa'
const MARKET = 'market/11111111@22222222'

const presets: Record<string, string> = {
  [ROUTER]: 'superagent-router',
  [MEMBER]: 'superagent-member',
  [OBSERVER]: 'superagent-observer',
  [ASSISTANT]: 'personal-assistant',
}
const presetOf = (id: string): string | undefined => presets[id]
const execAs = (id: string) => ({ signal: new AbortController().signal, agent: { id } }) as never

describe('#971 personal-assistant confirmation-card default-off gate & RoleTools boundary', () => {
  it('treats assistantCardPropose as an owner rule field and rejects non-boolean values', async () => {
    expect(touchesRules({ assistantCardPropose: true })).toBe(true)
    expect(touchesRules({ assistantCardPropose: false })).toBe(true)

    const h = new SuperagentHost({
      home: mkdtempSync(join(tmpdir(), 'pa-card-policy-')),
      logger: { info: () => {}, warn: () => {} },
      deliverToSession: () => true,
      interval: () => () => {},
      canvasTeam: name => (name === 'team' ? { local: [ROUTER, MEMBER, OBSERVER, ASSISTANT], remote: [] } : undefined),
      presetOf,
    })
    cleanupBeforeTempDirs(() => h.stop())

    expect(h.settings.assistantCardPropose).toBeUndefined()
    expect(h.assistantCardProposeOffered(ASSISTANT)).toBe(false)
    expect(h.saveSettings({ canvas: 'team', router: ROUTER, assistantCardPropose: 'yes' }, () => true, presetOf)).toMatchObject({ ok: false })
    expect(h.saveSettings({ canvas: 'team', router: ROUTER, assistantCardPropose: true }, () => true, presetOf)).toMatchObject({ ok: true })
    expect(h.assistantCardProposeOffered(ASSISTANT)).toBe(true)
    expect(h.assistantCardProposeOffered(ROUTER)).toBe(false)
    expect(h.assistantCardProposeOffered(MEMBER)).toBe(false)
    expect(h.assistantCardProposeOffered(OBSERVER)).toBe(false)

    // Turning it off restores default-off
    expect(h.saveSettings({ assistantCardPropose: false }, () => true, presetOf)).toMatchObject({ ok: true })
    expect(h.settings.assistantCardPropose).toBeUndefined()
    expect(h.assistantCardProposeOffered(ASSISTANT)).toBe(false)
  })

  it('keeps a2a_assistant_decision_propose hidden/refused by default, allows it only for assistant when enabled, and honors blockedTools', () => {
    expect(grantableTool('router', ASSISTANT_DECISION_PROPOSE_TOOL)).toBe(false)
    expect(grantableTool('member', ASSISTANT_DECISION_PROPOSE_TOOL)).toBe(false)
    expect(grantableTool('observer', ASSISTANT_DECISION_PROPOSE_TOOL)).toBe(false)
    expect(grantableTool('assistant', ASSISTANT_DECISION_PROPOSE_TOOL)).toBe(false)
    expect(roleToolRefusal('assistant', ASSISTANT_DECISION_PROPOSE_TOOL, undefined, [], [], ['market'])).toBeDefined()

    let enabled = false
    let blocked: string[] = []
    const restrictions: Array<readonly string[]> = []
    const known = ['read', 'bash', ASSISTANT_DECISION_PROPOSE_TOOL, 'mcp__market__work_create']
    const makeAgent = (id: string): RoleAgent => ({
      id,
      ctx: {
        [Symbol('dsh.scope')]: {},
        tools: {
          get: name => (known.includes(name) ? {} : undefined),
          schemas: () => known.map(name => ({ name })),
          restrict: filter => { restrictions.push(filter.deny ?? []); return () => {} },
        },
      },
    })
    const pa = makeAgent(ASSISTANT)
    const obs = makeAgent(OBSERVER)
    const mem = makeAgent(MEMBER)
    const rtr = makeAgent(ROUTER)

    const rt = new RoleTools({
      roleOf: id => (id === ASSISTANT ? 'assistant' : id === OBSERVER ? 'observer' : id === MEMBER ? 'member' : id === ROUTER ? 'router' : undefined),
      blockedOf: () => blocked,
      assistantMcpServersOf: () => ['market'],
      assistantCardProposeOf: id => id === ASSISTANT && enabled,
      agentOf: () => undefined,
      logger: { warn: () => {} },
    })

    // Default off: refused and hidden from assistant and all other roles
    expect(rt.guard(ASSISTANT_DECISION_PROPOSE_TOOL, pa)).toContain('not-granted')
    expect(rt.guard(ASSISTANT_DECISION_PROPOSE_TOOL, obs)).toContain('not-granted')
    expect(rt.guard(ASSISTANT_DECISION_PROPOSE_TOOL, mem)).toContain('not-granted')
    expect(rt.guard(ASSISTANT_DECISION_PROPOSE_TOOL, rtr)).toContain('not-granted')
    rt.sync(pa)
    expect(restrictions.at(-1)).toContain(ASSISTANT_DECISION_PROPOSE_TOOL)

    // Enabled: allowed & visible ONLY to assistant (still refused to router/member/observer)
    enabled = true
    expect(rt.guard(ASSISTANT_DECISION_PROPOSE_TOOL, pa)).toBeUndefined()
    expect(rt.guard(ASSISTANT_DECISION_PROPOSE_TOOL, obs)).toContain('not-granted')
    expect(rt.guard(ASSISTANT_DECISION_PROPOSE_TOOL, mem)).toContain('not-granted')
    expect(rt.guard(ASSISTANT_DECISION_PROPOSE_TOOL, rtr)).toContain('not-granted')
    rt.sync(pa)
    expect(restrictions.at(-1)).not.toContain(ASSISTANT_DECISION_PROPOSE_TOOL)

    // blockedTools still blocks it even while assistantCardPropose is on
    blocked = [ASSISTANT_DECISION_PROPOSE_TOOL]
    expect(rt.guard(ASSISTANT_DECISION_PROPOSE_TOOL, pa)).toContain('blocked')
    rt.sync(pa)
    expect(restrictions.at(-1)).toContain(ASSISTANT_DECISION_PROPOSE_TOOL)
  })
})

describe('#971 end-to-end a2a_assistant_decision_propose -> decisionPush -> decide/withdraw flow', () => {
  async function boot() {
    let nowMs = T0
    const delivered: Array<{ session: string; text: string }> = []
    const pushed: string[] = []
    const home = mkdtempSync(join(tmpdir(), 'pa-card-e2e-'))
    const h = new SuperagentHost({
      home,
      now: () => new Date(nowMs).toISOString(),
      logger: { info: () => {}, warn: () => {} },
      deliverToSession: (session, text) => { delivered.push({ session, text }); return true },
      interval: () => () => {},
      canvasTeam: name => (name === 'team' ? {
        local: [ROUTER, MEMBER, OBSERVER, ASSISTANT],
        remote: [{ ref: MARKET, slots: 1 }],
      } : undefined),
      handleOf: (id: string) => `dsh/${id.slice(8, 16)}`,
      memberDeclares: (ref: string, cap: string) => ref === MARKET && cap === 'teamRoster',
      rosterSend: async (_ref: string, text: string) => { pushed.push(text) },
      hostFingerprint: () => 'abcdef0123456789',
      sessionName: id => id,
      sessionLoaded: () => true,
      bootSettled: () => true,
      presetOf,
    } as never)
    cleanupBeforeTempDirs(() => h.stop())

    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    registerSuperagentTools(ctx, () => h)
    cleanupBeforeTempDirs(() => ctx.fiber.dispose())

    const callTool = async (name: string, actor: string, args: Record<string, unknown>) =>
      await ctx.tools.get(name)!.execute(args, execAs(actor)) as Record<string, unknown>

    const bodies = () => pushed.map(text => {
      expect(text.startsWith(`${DECISION_CARD_HEADER}\n`)).toBe(true)
      return JSON.parse(text.slice(DECISION_CARD_HEADER.length + 1)) as {
        event: string
        rev: number
        card: { id: string; proposer_kind: string; seat_id?: string; question: string; options: string[]; recommended: string; decided_option?: string | null }
      }
    })

    return {
      h,
      delivered,
      bodies,
      callTool,
      advance: (ms: number) => { nowMs += ms },
    }
  }

  it('refuses when off or non-assistant; when enabled, raises source=assistant card matching market sameAsShown, pushes with seat_id, and returns receipt directly to assistant without filing a team ticket', async () => {
    const env = await boot()
    expect(env.h.saveSettings({ canvas: 'team', router: ROUTER, decisionPush: true }, () => true, presetOf)).toMatchObject({ ok: true })

    // Default off -> refused
    expect(await env.callTool('a2a_assistant_decision_propose', ASSISTANT, {
      question: '是否放行事项 wi_101 到基础设施组？',
      options: ['放行', '暂不放行'],
      recommended: '放行',
      level: 'P1',
      reason: '本人要求确认后放行。',
    })).toMatchObject({ ok: false, code: 'not-granted' })

    // Turn on assistantCardPropose + autoApprove + observerDecides (to prove neither auto-approves nor observer-decides assistant cards!)
    expect(env.h.saveSettings({
      assistantCardPropose: true,
      autoApprove: { enabled: true },
      observerDecides: { maxLevel: 'P1', perHour: 10 },
    }, () => true, presetOf)).toMatchObject({ ok: true })

    // Non-assistant roles are still refused
    for (const actor of [ROUTER, MEMBER, OBSERVER]) {
      expect(await env.callTool('a2a_assistant_decision_propose', actor, {
        question: '非法调用',
        options: ['甲', '乙'],
        recommended: '甲',
        reason: '测试',
      }), actor).toMatchObject({ ok: false, code: 'not-assistant' })
    }

    // Personal assistant proposes a confirmation card
    const created = await env.callTool('a2a_assistant_decision_propose', ASSISTANT, {
      question: '是否放行事项 wi_101 到基础设施组？',
      options: ['放行', '暂不放行'],
      recommended: '放行',
      level: 'P2',
      reason: '放行属本人权限，提交确认卡由本人在市场「等你拍板」确认。',
    })
    expect(created).toMatchObject({ ok: true, source: 'assistant' })
    const cardId = String(created.id)
    const seatId = String(created.seat_id)
    expect(seatId).toMatch(PUSH_SEAT_ID)

    // Live card view exposes `source: 'assistant'` matching `proposer_kind: 'assistant'` for workbench-market `sameAsShown`
    const live = env.h.decisionCards().find(row => row.id === cardId)
    expect(live).toMatchObject({ id: cardId, source: 'assistant', by: ASSISTANT, level: 'P2', recommended: '放行' })

    // Decision push emits `created` with `proposer_kind: 'assistant'` and exact `seat_id`
    await env.h.decisionPush.tick()
    expect(env.bodies()).toHaveLength(1)
    expect(env.bodies()[0]).toMatchObject({
      event: 'created',
      card: { id: cardId, proposer_kind: 'assistant', seat_id: seatId, question: '是否放行事项 wi_101 到基础设施组？' },
    })
    expect(live!.source).toBe(env.bodies()[0]!.card.proposer_kind)

    // Neither autoApproveCards nor observerOrApproverDecide can touch an assistant confirmation card
    env.advance(10 * 60_000)
    expect(env.h.autoApproveCards()).toBe(0)
    expect(env.h.observerOrApproverDecide(OBSERVER, cardId, 'gen', '放行', '越权尝试')).toMatchObject({ ok: false })
    expect(env.h.decisionCards().some(row => row.id === cardId)).toBe(true)

    // Person confirms on market / owner decides -> receipt goes ONLY to ASSISTANT, ZERO team tickets/triggers opened!
    const decided = env.h.decide(cardId, 'choose', '放行', '同意放行', undefined, false, undefined, { name: '张三（市场确认）' })
    expect(decided).toMatchObject({ ok: true, id: cardId, source: 'assistant', seat_id: seatId, notified: true })
    expect(env.h.store.tickets.list()).toEqual([])
    expect(env.h.store.retentionInput().triggers).toEqual([])
    expect(env.delivered).toHaveLength(1)
    expect(env.delivered[0]!.session).toBe(ASSISTANT)
    expect(env.delivered[0]!.text).toContain('[确认卡回执]')
    expect(env.delivered[0]!.text).toContain(cardId)
    expect(env.delivered[0]!.text).toContain('决定：放行')

    // Decision push emits `decided` with the exact same `proposer_kind: 'assistant'` & `seat_id`
    await env.h.decisionPush.tick()
    expect(env.bodies()).toHaveLength(2)
    expect(env.bodies()[1]).toMatchObject({
      event: 'decided',
      card: { id: cardId, proposer_kind: 'assistant', seat_id: seatId, decided_option: '放行' },
    })
  })

  it('notifies assistant and pushes dropped when an open assistant confirmation card is withdrawn', async () => {
    const env = await boot()
    expect(env.h.saveSettings({ canvas: 'team', router: ROUTER, decisionPush: true, assistantCardPropose: true }, () => true, presetOf)).toMatchObject({ ok: true })

    const created = await env.callTool('a2a_assistant_decision_propose', ASSISTANT, {
      question: '是否退回事项 wi_202？',
      options: ['退回', '保留'],
      recommended: '退回',
      level: 'P1',
      reason: '待本人确认是否退回。',
    })
    const cardId = String(created.id)
    const seatId = String(created.seat_id)
    await env.h.decisionPush.tick()

    const withdrawn = env.h.decide(cardId, 'withdraw', undefined, '本人取消退回')
    expect(withdrawn).toMatchObject({ ok: true, id: cardId, state: 'withdrawn' })
    expect(env.delivered).toHaveLength(1)
    expect(env.delivered[0]!.session).toBe(ASSISTANT)
    expect(env.delivered[0]!.text).toContain('[确认卡已撤回]')
    expect(env.delivered[0]!.text).toContain('本人取消退回')

    await env.h.decisionPush.tick()
    expect(env.bodies()).toHaveLength(2)
    expect(env.bodies()[1]).toMatchObject({
      event: 'dropped',
      card: { id: cardId, proposer_kind: 'assistant', seat_id: seatId },
    })
  })
})
