// @vitest-environment node
/**
 * #909 Slice 3i (S3i) — superagent `s5-high-risk` actions (`decision/propose` / `a2a_decision_propose`,
 * `decision/decide` / `a2a_decision_decide`, `outbound/request` / `a2a_outbound_request`) on
 * `A2aToolDispatcher` behind `superagentProgressiveDisclosure` (default OFF).
 *
 * Verifies:
 *  - All 3 superagent `s5-high-risk` actions are enrolled in `PILOT_ALIASES` within `A2A_BUDGETS`, leaving
 *    only the 2 non-superagent `s5-high-risk` actions (`network/route`, `file/send`) outside this branch;
 *  - switch OFF preserves full descriptions; switch ON cuts all 3 descriptions by ≥80% to ≤58-char aliases
 *    while leaving unenrolled `a2a_user` completely untouched;
 *  - exact legacy vs root execution equivalence for:
 *      1. `decision/propose` (observer card creation + `stageCardFiles` + `proposeDecision`),
 *      2. `decision/decide` (delegated approval note + `assistantEventsSettle`, observer `revoke_grant`,
 *         member `revoke_grant` refusal, observer peer-channel decision gate),
 *      3. `outbound/request` (P0 outbound card creation for router, member, and observer);
 *  - canonical `ActionJournal` IDs (`a2a_decision_propose` / `a2a_decision_decide` / `a2a_outbound_request`),
 *    `a2aPeerContent: false` (`local`), strict role boundaries, owner blocks, and real `RoleTools` wiring.
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import { ActionJournal } from '../../src/superagent/host/action-identity.ts'
import {
  DECISION_OUTBOUND_ACTION_HELP,
  DECISION_OUTBOUND_PILOT_ACTIONS,
  decisionOutboundCapabilityId,
  enrollDecisionOutboundPilot,
} from '../../src/superagent/host/decision-outbound-dispatch.ts'
import { createProgressiveDisclosure, PILOT_ALIASES } from '../../src/superagent/host/progressive-wiring.ts'
import { RoleTools, type Role, type RoleAgent } from '../../src/superagent/host/role-tools.ts'
import type { RegisteredLegacyTool } from '../../src/superagent/host/ticket-dispatch.ts'
import { A2aToolDispatcher, type DispatchCallerContext } from '../../src/superagent/host/tool-dispatch.ts'
import {
  A2A_BUDGETS,
  A2A_TOOL_MANIFEST,
  legacyAliasDescription,
  resolveCanonicalAction,
} from '../../src/superagent/host/tool-manifest.ts'
import { registerSuperagentTools } from '../../src/superagent/host/tools.ts'

interface FakeToolDef extends RegisteredLegacyTool {
  readonly name: string
  readonly description: string
}

function makeRegistry() {
  const map = new Map<string, FakeToolDef>()
  return {
    map,
    ctx: {
      tools: {
        register: (def: FakeToolDef) => { map.set(def.name, def); return () => { map.delete(def.name) } },
      },
    },
    lookup: (id: string) => map.get(id),
  }
}

function makeFakeHost(opts: { observers?: readonly string[]; peerCards?: readonly string[]; allowPeerDecision?: boolean } = {}) {
  const observerSet = new Set(opts.observers ?? ['o1'])
  const peerCardSet = new Set(opts.peerCards ?? ['card-peer'])
  const calls: Array<{ op: string; by: string; payload: unknown }> = []
  const settled: Array<{ by: string; reason: string }> = []
  return {
    calls,
    settled,
    host: {
      isObserver: (id: string) => observerSet.has(id),
      stageCardFiles: (_by: string, files?: string[]) => ({ ok: true as const, files: (files ?? []).map(f => ({ name: f })) }),
      proposeDecision: (source: string, by: string, question: string, spec: unknown, reason: string, files: unknown, extra: unknown) => {
        calls.push({ op: 'proposeDecision', by, payload: { source, question, spec, reason, files, extra } })
        return { ok: true, card_id: 'card-proposed-1', source, question, reason }
      },
      peerChannelAdmin: (by: string, action: string, cardId: unknown, reason: unknown) => {
        calls.push({ op: 'peerChannelAdmin', by, payload: { action, cardId, reason } })
        return { ok: true, revoked: true, grant_id: cardId }
      },
      isPeerChannelCard: (id: string) => peerCardSet.has(id),
      checkPeerDecision: async (id: string, option: unknown) => {
        calls.push({ op: 'checkPeerDecision', by: id, payload: { option } })
        return opts.allowPeerDecision !== false
      },
      observerOrApproverDecide: (by: string, cardId: string, generation: unknown, option: unknown, reason: unknown) => {
        calls.push({ op: 'observerOrApproverDecide', by, payload: { cardId, generation, option, reason } })
        return { ok: true, approved: option === 'Approve', card_id: cardId, option }
      },
      assistantEventsSettle: (by: string, reason: string) => {
        settled.push({ by, reason })
      },
      requestOutbound: async (by: string, args: unknown) => {
        calls.push({ op: 'requestOutbound', by, payload: args })
        return { ok: true, card_id: 'card-outbound-1', by, args }
      },
    },
  }
}

function caller(
  role: DispatchCallerContext['role'],
  session: string,
  extra: Partial<DispatchCallerContext> = {},
): DispatchCallerContext {
  return {
    authenticated: true,
    role,
    executorSession: session,
    authoritySession: session,
    granted: [],
    blocked: [],
    allowedMcpServers: [],
    ...extra,
  }
}

describe('#909 S3i decision/* & outbound/request — manifest accounting, budgets, and switch discipline', () => {
  it('enrolls all three superagent s5-high-risk actions within A2A_BUDGETS and leaves only network/route & file/send outside this branch', () => {
    expect(DECISION_OUTBOUND_PILOT_ACTIONS).toEqual([
      ['decision', 'propose'],
      ['decision', 'decide'],
      ['outbound', 'request'],
    ])
    for (const [domain, action] of DECISION_OUTBOUND_PILOT_ACTIONS) {
      const entry = resolveCanonicalAction(domain, action)
      expect(entry, `${domain}/${action}`).toBeDefined()
      expect(entry!.wave).toBe('s5-high-risk')
      expect(entry!.peerContent).toBe('local')
      expect(entry!.teamScoped).toBe(true)
      const capId = decisionOutboundCapabilityId(domain, action)
      expect(capId).toBe(entry!.capabilityId)
      expect(PILOT_ALIASES.get(capId)).toBe(legacyAliasDescription(domain, action))
      expect(PILOT_ALIASES.get(capId)!.length).toBeLessThanOrEqual(A2A_BUDGETS.legacyAliasChars)
      const help = DECISION_OUTBOUND_ACTION_HELP[`${domain}/${action}` as keyof typeof DECISION_OUTBOUND_ACTION_HELP]
      expect(help.summary.length).toBeGreaterThan(10)
      expect(JSON.stringify(help).length).toBeLessThanOrEqual(A2A_BUDGETS.helpActionChars)
    }

    expect(() => decisionOutboundCapabilityId('network', 'route')).toThrow(/not an S3i decision\/outbound action/)
    expect(() => decisionOutboundCapabilityId('team', 'read')).toThrow(/not an S3i decision\/outbound action/)

    const s1Blueprint = A2A_TOOL_MANIFEST.filter(e => e.wave === 's1-blueprint')
    const wired = new Set<string>([...PILOT_ALIASES.keys(), ...s1Blueprint.map(e => e.capabilityId)])
    const remaining = A2A_TOOL_MANIFEST.filter(e => !wired.has(e.capabilityId))
    // On this branch (before S3h merges), only network/route & file/send remain; once S3h merges, 48/48 are wired.
    expect(remaining.every(e => e.capabilityId === 'a2a_route' || e.capabilityId === 'a2a_file_send')).toBe(true)
  })

  it('switch OFF keeps full descriptions unchanged; switch ON cuts all three by ≥80% without touching a2a_user', () => {
    const offReg = makeRegistry()
    const onReg = makeRegistry()
    const progressive = createProgressiveDisclosure()
    registerSuperagentTools(offReg.ctx as never, () => undefined)
    registerSuperagentTools(onReg.ctx as never, () => undefined, progressive.alias)

    let totalBefore = 0
    let totalAfter = 0
    for (const [domain, action] of DECISION_OUTBOUND_PILOT_ACTIONS) {
      const name = decisionOutboundCapabilityId(domain, action)
      const offDesc = offReg.map.get(name)!.description
      const onDesc = onReg.map.get(name)!.description
      expect(offDesc.startsWith('Legacy alias:'), name).toBe(false)
      expect(onDesc, name).toBe(legacyAliasDescription(domain, action))
      expect(onDesc.length, name).toBeLessThanOrEqual(A2A_BUDGETS.legacyAliasChars)
      totalBefore += offDesc.length
      totalAfter += onDesc.length
    }
    expect(totalAfter).toBeLessThanOrEqual(totalBefore * 0.2)
    expect(onReg.map.get('a2a_user')!.description).toBe(offReg.map.get('a2a_user')!.description)
  })
})

describe('#909 S3i decision/* & outbound/request — equivalence, journal, and real RoleTools wiring', () => {
  it('matches legacy execution on propose, decide (approve, revoke_grant, peer-channel gate), and outbound/request', async () => {
    const reg = makeRegistry()
    const fake = makeFakeHost({ observers: ['o1'], peerCards: ['card-peer-denied'], allowPeerDecision: false })
    registerSuperagentTools(reg.ctx as never, () => fake.host as never)

    const journalRows: Array<{ capabilityId: string; phase: string; peerContent?: boolean }> = []
    const journal = new ActionJournal({
      dir: '/virtual-journal',
      persistLine: (_file, line) => { journalRows.push(JSON.parse(line) as { capabilityId: string; phase: string; peerContent?: boolean }) },
    })
    const dispatcher = new A2aToolDispatcher({ journal })
    expect(enrollDecisionOutboundPilot(dispatcher, reg.lookup)).toEqual([
      'decision/propose',
      'decision/decide',
      'outbound/request',
    ])

    // 1. decision/propose (observer)
    const proposeParams = {
      question: 'Ship v2?',
      options: ['Ship', 'Hold'],
      recommended: 'Ship',
      level: 'P1',
      reason: 'All checks passed.',
      ticket_id: 'tk-1',
    }
    const directPropose = await reg.map.get('a2a_decision_propose')!.execute(proposeParams, { agent: { id: 'o1' } })
    const rootPropose = await dispatcher.dispatch(caller('observer', 'o1'), {
      domain: 'decision',
      action: 'propose',
      params: proposeParams,
    })
    expect(rootPropose.ok && rootPropose.kind === 'action').toBe(true)
    if (rootPropose.ok && rootPropose.kind === 'action') {
      expect(rootPropose.value).toEqual(directPropose)
      expect(rootPropose.identity.capabilityId).toBe('a2a_decision_propose')
      expect(rootPropose.presentationMeta.a2aPeerContent).toBe(false)
    }

    // 2. decision/decide (member approving outbound card -> note + assistantEventsSettle)
    const decideParams = { card_id: 'card-out-1', generation: 'g1', option: 'Approve', reason: 'Verified scope.' }
    const directDecide = await reg.map.get('a2a_decision_decide')!.execute(decideParams, { agent: { id: 'm1' } })
    const rootDecide = await dispatcher.dispatch(caller('member', 'm1'), {
      domain: 'decision',
      action: 'decide',
      params: decideParams,
    })
    expect(rootDecide.ok && rootDecide.kind === 'action').toBe(true)
    if (rootDecide.ok && rootDecide.kind === 'action') {
      expect(rootDecide.value).toEqual(directDecide)
      expect(String((rootDecide.value as { note?: string }).note)).toContain('Approved.')
      expect(rootDecide.identity.capabilityId).toBe('a2a_decision_decide')
      expect(rootDecide.presentationMeta.a2aPeerContent).toBe(false)
    }
    expect(fake.settled.filter(s => s.by === 'm1' && s.reason === 'Verified scope.')).toHaveLength(2)

    // 3. decision/decide with revoke_grant=true: observer succeeds; member refused with `not-authorized`.
    const revokeParams = { card_id: 'grant-9', revoke_grant: true, option: 'revoke', reason: 'No longer needed.' }
    const directRevokeObs = await reg.map.get('a2a_decision_decide')!.execute(revokeParams, { agent: { id: 'o1' } })
    const rootRevokeObs = await dispatcher.dispatch(caller('observer', 'o1'), {
      domain: 'decision',
      action: 'decide',
      params: revokeParams,
    })
    expect(rootRevokeObs.ok && rootRevokeObs.kind === 'action').toBe(true)
    if (rootRevokeObs.ok && rootRevokeObs.kind === 'action') expect(rootRevokeObs.value).toEqual(directRevokeObs)

    const rootRevokeMem = await dispatcher.dispatch(caller('member', 'm1'), {
      domain: 'decision',
      action: 'decide',
      params: revokeParams,
    })
    expect(rootRevokeMem).toMatchObject({ ok: false, kind: 'error', code: 'not-authorized' })

    // 4. decision/decide on peer-channel card when checkPeerDecision returns false -> `not-granted`.
    const peerCardDenied = await dispatcher.dispatch(caller('observer', 'o1'), {
      domain: 'decision',
      action: 'decide',
      params: { card_id: 'card-peer-denied', option: 'Approve', reason: 'Attempt peer grant.' },
    })
    expect(peerCardDenied).toMatchObject({ ok: false, kind: 'error', code: 'not-granted' })

    // 5. outbound/request (router, member, observer)
    const outboundParams = {
      ticket_id: 'tk-1',
      address: 'ops/canvas/build',
      text: 'Check release tag.',
      why: 'Need confirmation before publish.',
      files: ['summary.md'],
    }
    for (const [role, sid] of [['router', 'r1'], ['member', 'm1'], ['observer', 'o1']] as const) {
      const directOut = await reg.map.get('a2a_outbound_request')!.execute(outboundParams, { agent: { id: sid } })
      const rootOut = await dispatcher.dispatch(caller(role, sid), {
        domain: 'outbound',
        action: 'request',
        params: outboundParams,
      })
      expect(rootOut.ok && rootOut.kind === 'action', role).toBe(true)
      if (rootOut.ok && rootOut.kind === 'action') {
        expect(rootOut.value).toEqual(directOut)
        expect(rootOut.identity.capabilityId).toBe('a2a_outbound_request')
        expect(rootOut.presentationMeta.a2aPeerContent).toBe(false)
      }
    }

    const settledRows = journalRows.filter(r => r.phase === 'settled')
    expect(settledRows.map(r => r.capabilityId)).toEqual([
      'a2a_decision_propose',
      'a2a_decision_decide',
      'a2a_decision_decide',
      'a2a_decision_decide',
      'a2a_decision_decide',
      'a2a_outbound_request',
      'a2a_outbound_request',
      'a2a_outbound_request',
    ])
    expect(settledRows.every(r => r.peerContent === false)).toBe(true)
  })

  it('enforces exact role boundaries, owner blocks, and help visibility through real createProgressiveDisclosure wiring', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const fake = makeFakeHost({ observers: ['o1'] })
    const progressive = createProgressiveDisclosure()
    registerSuperagentTools(ctx, () => fake.host as never, progressive.alias)

    const presetKey = {}
    createScope(ctx, presetKey)
    const roleMap: Record<string, Role | undefined> = {
      r1: 'router',
      m1: 'member',
      o1: 'observer',
      b1: 'builder',
      a1: 'assistant',
      p1: undefined,
    }
    const agents = new Map<string, RoleAgent & { ctx: Context }>()
    for (const id of Object.keys(roleMap)) {
      const agent = { id } as { id: string; ctx?: Context }
      const scope = createScope(ctx, agent, { parent: presetKey })
      agent.ctx = Object.create(scope.ctx, { tools: { value: scope.ctx.get('tools') } }) as Context
      agents.set(id, agent as unknown as RoleAgent & { ctx: Context })
    }

    const blockedBySession: Record<string, readonly string[]> = {}
    let haltedMember: string | undefined
    const roles = new RoleTools({
      progressive: progressive.roleHooks,
      roleOf: id => roleMap[id],
      blockedOf: id => blockedBySession[id] ?? [],
      haltedOf: id => (id === 'm1' ? haltedMember : undefined),
      agentOf: id => agents.get(id),
      logger: { warn: () => {} },
    })
    const done = progressive.finish(ctx, roles, () => {})
    expect(done.rootRegistered).toBe(true)
    expect(done.enrolled).toEqual(expect.arrayContaining([
      'a2a_decision_propose',
      'a2a_decision_decide',
      'a2a_outbound_request',
    ]))
    for (const agent of agents.values()) roles.sync(agent)

    const calls = {
      propose: { domain: 'decision', action: 'propose', params: { question: 'Q?', options: ['A', 'B'], recommended: 'A', reason: 'R' } },
      decide: { domain: 'decision', action: 'decide', params: { card_id: 'c1', option: 'A', reason: 'R' } },
      outbound: { domain: 'outbound', action: 'request', params: { ticket_id: 't1', address: 'ops/11111111', text: 'hi', why: 'need' } },
    }
    const legacy = { propose: 'a2a_decision_propose', decide: 'a2a_decision_decide', outbound: 'a2a_outbound_request' } as const

    // Guard parity across all 6 roles × 3 actions.
    for (const [id, agent] of agents) {
      for (const k of ['propose', 'decide', 'outbound'] as const) {
        expect(roles.guard('a2a', agent, calls[k]), `${id}:${k}`).toBe(roles.guard(legacy[k], agent, calls[k].params))
      }
    }

    const rootTool = ctx.tools.get('a2a') as unknown as {
      execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>>
    }

    // Disallowed roles are refused with zero handler calls:
    // - decision/propose: refused for router, member, builder, assistant, ordinary
    for (const id of ['r1', 'm1', 'b1', 'a1', 'p1']) {
      expect(await rootTool.execute(calls.propose, { agent: agents.get(id) }), `propose:${id}`).toMatchObject({ ok: false, code: 'unauthorized' })
    }
    // - decision/decide: refused for router, builder, assistant, ordinary
    for (const id of ['r1', 'b1', 'a1', 'p1']) {
      expect(await rootTool.execute(calls.decide, { agent: agents.get(id) }), `decide:${id}`).toMatchObject({ ok: false, code: 'unauthorized' })
    }
    // - outbound/request: refused for builder, assistant, ordinary
    for (const id of ['b1', 'a1', 'p1']) {
      expect(await rootTool.execute(calls.outbound, { agent: agents.get(id) }), `outbound:${id}`).toMatchObject({ ok: false, code: 'unauthorized' })
    }
    // Unauthenticated call refused.
    expect(await rootTool.execute(calls.outbound, {})).toMatchObject({ ok: false, code: 'unauthenticated' })
    expect(fake.calls).toHaveLength(0)

    // Role-filtered help visibility:
    const mHelp = await rootTool.execute({ domain: 'decision', action: 'help' }, { agent: agents.get('m1') })
    expect(mHelp.ok).toBe(true)
    expect(JSON.stringify(mHelp)).toContain('decide')
    expect(JSON.stringify(mHelp)).not.toContain('propose')

    const oHelp = await rootTool.execute({ domain: 'decision', action: 'help' }, { agent: agents.get('o1') })
    expect(oHelp.ok).toBe(true)
    expect(JSON.stringify(oHelp)).toContain('decide')
    expect(JSON.stringify(oHelp)).toContain('propose')

    const rDecisionHelp = await rootTool.execute({ domain: 'decision', action: 'help' }, { agent: agents.get('r1') })
    expect(rDecisionHelp.ok).toBe(false)
    const rOutboundHelp = await rootTool.execute({ domain: 'outbound', action: 'help' }, { agent: agents.get('r1') })
    expect(rOutboundHelp.ok).toBe(true)
    expect(JSON.stringify(rOutboundHelp)).toContain('request')

    // Team protocol tools (decision/*, outbound/request) are non-blockable per #825 blockableTool parity:
    // guard and dispatcher both keep them open on blockedOf, while haltedOf (owner stop-hand) refuses both doors identically.
    blockedBySession.m1 = ['decision/decide', 'a2a_outbound_request']
    expect(roles.guard('a2a', agents.get('m1'), calls.decide)).toBe(roles.guard('a2a_decision_decide', agents.get('m1'), calls.decide.params))
    expect(roles.guard('a2a', agents.get('m1'), calls.outbound)).toBe(roles.guard('a2a_outbound_request', agents.get('m1'), calls.outbound.params))
    haltedMember = 'T-STOP'
    expect(roles.guard('a2a', agents.get('m1'), calls.decide)).toContain('was stopped by a person')
    expect(roles.guard('a2a', agents.get('m1'), calls.decide)).toBe(roles.guard('a2a_decision_decide', agents.get('m1'), calls.decide.params))
    expect(roles.guard('a2a', agents.get('m1'), calls.outbound)).toContain('was stopped by a person')
    expect(roles.guard('a2a', agents.get('m1'), calls.outbound)).toBe(roles.guard('a2a_outbound_request', agents.get('m1'), calls.outbound.params))
    expect(fake.calls).toHaveLength(0)
  })
})
