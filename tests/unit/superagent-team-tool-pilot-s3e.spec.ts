// @vitest-environment node
/**
 * #909 Slice 3e (S3e) — router `team/*` (11 actions) and `tool/request` (1 action)
 * progressive-disclosure pilot tests.
 *
 * Verifies manifest alignment, real `registerSuperagentTools` description aliasing (off vs on, ≥80% drop),
 * positive root vs legacy equivalence across all twelve actions (including `team/read` `outbound_result`
 * `a2aOutboundBody` taint preservation, D10 owner gates on `team/request` & `team/rules-apply`, and
 * `tool/request` grantable/already-yours guards), strict cross-role/ordinary/unauthenticated refusals
 * with zero execution, role-filtered L1/L2/L3 help (never executing business handlers), and canonical
 * ActionJournal identity recording.
 */
import { describe, expect, it } from 'vitest'
import { ActionJournal } from '../../src/superagent/host/action-identity.ts'
import { createProgressiveDisclosure, PILOT_ALIASES } from '../../src/superagent/host/progressive-wiring.ts'
import type { Role } from '../../src/superagent/host/role-tools.ts'
import {
  enrollTeamToolPilot,
  TEAM_TOOL_ACTION_HELP,
  TEAM_TOOL_PILOT_ACTIONS,
  teamToolCapabilityId,
  type TeamToolKey,
} from '../../src/superagent/host/team-tool-dispatch.ts'
import type { RegisteredLegacyTool } from '../../src/superagent/host/ticket-dispatch.ts'
import { A2aToolDispatcher, type DispatchCallerContext } from '../../src/superagent/host/tool-dispatch.ts'
import { A2A_BUDGETS, A2A_ROOT_TOOL_NAME, legacyAliasDescription, resolveCanonicalAction } from '../../src/superagent/host/tool-manifest.ts'
import { registerSuperagentTools } from '../../src/superagent/host/tools.ts'

interface RegisteredEntry {
  readonly name: string
  readonly description: string
  readonly execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<Record<string, unknown>>
}

function makeRegistry() {
  const map = new Map<string, RegisteredEntry>()
  const ctx = {
    tools: {
      register: (tool: RegisteredEntry) => { map.set(tool.name, tool) },
      get: (name: string) => map.get(name),
    },
  }
  return {
    ctx,
    map,
    lookup: (id: string): RegisteredLegacyTool | undefined => {
      const found = map.get(id)
      return found === undefined ? undefined : { execute: (args, exec) => found.execute(args as Record<string, unknown>, exec as Record<string, unknown>) }
    },
  }
}

interface RecordedCall {
  readonly method: string
  readonly args: readonly unknown[]
}

function makeFakeRouterHost(opts: { personReply?: { text: string; atMs: number } } = {}) {
  const calls: RecordedCall[] = []
  let personReply = opts.personReply
  const host = {
    routerSession: 'session-router',
    settings: { blockedTools: [] as string[], serves: undefined },
    store: {
      tickets: { recent: () => [{ id: 'tk-1', title: 'Alpha', ended: null, origin: { triggerIds: ['tr-1'] } }] },
      messages: { get: () => ({ status: 'sent' }) },
    },
    engine: {
      candidate: (id: string) => (id === 'tr-1' ? { id: 'tr-1', text: 'Part A and Part B' } : undefined),
      reply: (req: unknown) => { calls.push({ method: 'reply', args: [req] }); return { id: 'msg-1', status: 'sent', req } },
      requestStatus: (ticketId: string) => { calls.push({ method: 'requestStatus', args: [ticketId] }); return { ticketId, sent: true } },
    },
    executor: {
      decisionCardsOfTicket: () => [],
    },
    pass: () => { calls.push({ method: 'pass', args: [] }) },
    ticket: (id: string) => (id === 'tk-1' ? { id: 'tk-1', stage: 'working' } : undefined),
    queueOf: () => undefined,
    recentDecisions: () => [{ id: 'dec-1', kind: 'accept' }],
    outboundResult: (_caller: string, ticketId: string, taskId: string) => {
      calls.push({ method: 'outboundResult', args: [ticketId, taskId] })
      return { ok: true, ticketId, taskId, body: 'approved outbound payload' }
    },
    noteAs: (ticketId: string, text: string, by: string) => {
      calls.push({ method: 'noteAs', args: [ticketId, text, by] })
      return { id: ticketId }
    },
    personMessageOf: (_id: string) => personReply,
    requestForPerson: (person: unknown) => {
      calls.push({ method: 'requestForPerson', args: [person] })
      return { ok: true, trigger_id: 'tr-person-1' }
    },
    assignTicket: (ticketId: string, member: string) => {
      calls.push({ method: 'assignTicket', args: [ticketId, member] })
      return { ok: true, ticketId, member }
    },
    proposeRules: (scope: string, by: string, value: unknown, reason: string) => {
      calls.push({ method: 'proposeRules', args: [scope, by, value, reason] })
      return { ok: true, scope, by, reason, state: 'pending' }
    },
    applyRules: (scope: string, by: string, person: unknown) => {
      calls.push({ method: 'applyRules', args: [scope, by, person] })
      if (person === undefined) return { ok: false, code: 'not-the-owner', error: 'owner reply required' }
      return { ok: true, scope, by, applied: true }
    },
    stageCardFiles: (_by: string, files?: string[]) => ({ ok: true as const, files: files ?? [] }),
    proposeDecision: (source: string, by: string, question: string, spec: unknown, reason: string) => {
      calls.push({ method: 'proposeDecision', args: [source, by, question, spec, reason] })
      return { ok: true, id: 'card-1', source, question }
    },
    toolRoleOf: (id: string) => (id === 'session-router' ? 'router' : id === 'session-member' ? 'member' : undefined),
    grantedTools: () => [] as string[],
    requestTool: (by: string, role: string, name: string, why: string) => {
      calls.push({ method: 'requestTool', args: [by, role, name, why] })
      return { ok: true, id: 'card-tool-1', tool: name }
    },
    wrongId: (kind: string, id: string) => `unknown ${kind}: ${id}`,
  }
  return {
    host,
    calls,
    setPersonReply: (next: { text: string; atMs: number } | undefined) => { personReply = next },
  }
}

const caller = (role: Role | undefined, session: string, extra: Partial<DispatchCallerContext> = {}): DispatchCallerContext => ({
  authenticated: true,
  ...(role !== undefined ? { role } : {}),
  executorSession: session,
  authoritySession: session,
  agent: { id: session },
  transportName: A2A_ROOT_TOOL_NAME,
  ...extra,
})

describe('#909 S3e router team/* & tool/request pilot — manifest alignment & description aliasing', () => {
  it('aligns all twelve actions with A2A_TOOL_MANIFEST, PILOT_ALIASES, and ≤58-char legacy alias budgets', () => {
    expect(TEAM_TOOL_PILOT_ACTIONS).toHaveLength(12)
    for (const [domain, action] of TEAM_TOOL_PILOT_ACTIONS) {
      const entry = resolveCanonicalAction(domain, action)
      expect(entry, `${domain}/${action}`).toBeDefined()
      expect(entry!.wave).toBe('s4-team')
      expect(entry!.teamScoped).toBe(true)
      const capId = teamToolCapabilityId(domain, action)
      expect(capId).toBe(entry!.capabilityId)
      const alias = legacyAliasDescription(domain, action)
      expect(alias.length, capId).toBeLessThanOrEqual(A2A_BUDGETS.legacyAliasChars)
      expect(PILOT_ALIASES.get(capId)).toBe(alias)
      const help = TEAM_TOOL_ACTION_HELP[`${domain}/${action}` as TeamToolKey]
      expect(help.summary.length).toBeGreaterThan(10)
    }
    expect(resolveCanonicalAction('team', 'read')!.peerContent).toBe('outbound-body')
    expect(() => teamToolCapabilityId('team', 'peer-message')).toThrow(/not an S3e team\/tool action/)
    expect(() => teamToolCapabilityId('outbound', 'request')).toThrow(/not an S3e team\/tool action/)
  })

  it('switch OFF keeps full descriptions unchanged; switch ON cuts all twelve descriptions by ≥80% without touching unenrolled tools', () => {
    const offReg = makeRegistry()
    const onReg = makeRegistry()
    const progressive = createProgressiveDisclosure()
    registerSuperagentTools(offReg.ctx as never, () => undefined)
    registerSuperagentTools(onReg.ctx as never, () => undefined, progressive.alias)

    const s3eNames = TEAM_TOOL_PILOT_ACTIONS.map(([d, a]) => teamToolCapabilityId(d, a))
    let totalBefore = 0
    let totalAfter = 0
    for (const [domain, action] of TEAM_TOOL_PILOT_ACTIONS) {
      const name = teamToolCapabilityId(domain, action)
      const offDesc = offReg.map.get(name)!.description
      const onDesc = onReg.map.get(name)!.description
      expect(offDesc.startsWith('Legacy alias:'), name).toBe(false)
      expect(onDesc, name).toBe(legacyAliasDescription(domain, action))
      expect(onDesc.length, name).toBeLessThanOrEqual(A2A_BUDGETS.legacyAliasChars)
      totalBefore += offDesc.length
      totalAfter += onDesc.length
    }
    expect(totalAfter).toBeLessThanOrEqual(totalBefore * 0.2)

    // Unenrolled tools in registerSuperagentTools keep their exact full descriptions.
    for (const untouched of ['a2a_decision_propose', 'a2a_decision_decide', 'a2a_outbound_request', 'a2a_team_message']) {
      expect(s3eNames).not.toContain(untouched)
      expect(onReg.map.get(untouched)!.description).toBe(offReg.map.get(untouched)!.description)
    }
  })
})

describe('#909 S3e router team/* & tool/request pilot — equivalence, security boundaries, and help', () => {
  it('matches legacy execution across router actions, preserving outboundBody taint, D10 gates, and tool/request guards', async () => {
    const reg = makeRegistry()
    const fake = makeFakeRouterHost()
    registerSuperagentTools(reg.ctx as never, () => fake.host as never)
    const journalRows: Array<{ capabilityId: string; phase: string }> = []
    const journal = new ActionJournal({
      dir: '/virtual-journal',
      persistLine: (_file, line) => { journalRows.push(JSON.parse(line) as { capabilityId: string; phase: string }) },
    })
    const dispatcher = new A2aToolDispatcher({ journal })
    const enrolled = enrollTeamToolPilot(dispatcher, reg.lookup)
    expect(enrolled).toHaveLength(12)

    const routerCtx = caller('router', 'session-router')
    const routerExec = { agent: { id: 'session-router' } }

    // 1. team/read (tickets + outbound_result taint marking)
    const directRead = await reg.map.get('superagent_read')!.execute({ kind: 'tickets' }, routerExec)
    const rootRead = await dispatcher.dispatch(routerCtx, { domain: 'team', action: 'read', params: { kind: 'tickets' } })
    expect(rootRead.ok && rootRead.kind === 'action').toBe(true)
    if (rootRead.ok && rootRead.kind === 'action') expect(rootRead.value).toEqual(directRead)

    const rootOutbound = await dispatcher.dispatch(routerCtx, { domain: 'team', action: 'read', params: { kind: 'outbound_result', ticket_id: 'tk-1', task_id: 'task-9' } })
    expect(rootOutbound.ok && rootOutbound.kind === 'action').toBe(true)
    if (rootOutbound.ok && rootOutbound.kind === 'action') {
      expect(rootOutbound.value).toMatchObject({ ok: true, body: 'approved outbound payload' })
      expect(rootOutbound.presentationMeta).toMatchObject({ a2aOutboundBody: true })
    }

    // 2. team/reply, team/note, team/status, team/assign
    const directReply = await reg.map.get('superagent_reply')!.execute({ purpose: 'answer', trigger_id: 'tr-1', text: 'Done' }, routerExec)
    const rootReply = await dispatcher.dispatch(routerCtx, { domain: 'team', action: 'reply', params: { purpose: 'answer', trigger_id: 'tr-1', text: 'Done' } })
    expect(rootReply.ok && rootReply.kind === 'action').toBe(true)
    if (rootReply.ok && rootReply.kind === 'action') expect(rootReply.value).toEqual(directReply)

    const directNote = await reg.map.get('superagent_note')!.execute({ ticket_id: 'tk-1', text: 'Fact' }, routerExec)
    const rootNote = await dispatcher.dispatch(routerCtx, { domain: 'team', action: 'note', params: { ticket_id: 'tk-1', text: 'Fact' } })
    expect(rootNote.ok && rootNote.kind === 'action').toBe(true)
    if (rootNote.ok && rootNote.kind === 'action') expect(rootNote.value).toEqual(directNote)

    const directStatus = await reg.map.get('superagent_status')!.execute({ ticket_id: 'tk-1' }, routerExec)
    const rootStatus = await dispatcher.dispatch(routerCtx, { domain: 'team', action: 'status', params: { ticket_id: 'tk-1' } })
    expect(rootStatus.ok && rootStatus.kind === 'action').toBe(true)
    if (rootStatus.ok && rootStatus.kind === 'action') expect(rootStatus.value).toEqual(directStatus)

    const directAssign = await reg.map.get('superagent_assign')!.execute({ ticket_id: 'tk-1', member: 'session-member' }, routerExec)
    const rootAssign = await dispatcher.dispatch(routerCtx, { domain: 'team', action: 'assign', params: { ticket_id: 'tk-1', member: 'session-member' } })
    expect(rootAssign.ok && rootAssign.kind === 'action').toBe(true)
    if (rootAssign.ok && rootAssign.kind === 'action') expect(rootAssign.value).toEqual(directAssign)

    // 3. team/request & team/rules-apply D10 owner gate parity
    const directReqDenied = await reg.map.get('superagent_request')!.execute({}, routerExec)
    const rootReqDenied = await dispatcher.dispatch(routerCtx, { domain: 'team', action: 'request', params: {} })
    expect(directReqDenied).toMatchObject({ ok: false, code: 'not-the-owner' })
    expect(rootReqDenied).toMatchObject({ ok: false, kind: 'error', code: 'not-the-owner', error: JSON.stringify(directReqDenied) })

    const directApplyDenied = await reg.map.get('superagent_rules_apply')!.execute({ scope: 'dispatch' }, routerExec)
    const rootApplyDenied = await dispatcher.dispatch(routerCtx, { domain: 'team', action: 'rules-apply', params: { scope: 'dispatch' } })
    expect(rootApplyDenied).toMatchObject({ ok: false, kind: 'error', code: 'not-the-owner', error: JSON.stringify(directApplyDenied) })

    fake.setPersonReply({ text: '同意', atMs: 1_700_000_000_000 })
    const rootReqOk = await dispatcher.dispatch(routerCtx, { domain: 'team', action: 'request', params: {} })
    expect(rootReqOk.ok && rootReqOk.kind === 'action').toBe(true)
    const rootProposeRules = await dispatcher.dispatch(routerCtx, { domain: 'team', action: 'rules-propose', params: { scope: 'dispatch', text: 'Rule', reason: 'Sync' } })
    expect(rootProposeRules.ok && rootProposeRules.kind === 'action').toBe(true)
    const rootApplyOk = await dispatcher.dispatch(routerCtx, { domain: 'team', action: 'rules-apply', params: { scope: 'dispatch' } })
    expect(rootApplyOk.ok && rootApplyOk.kind === 'action').toBe(true)

    // 4. team/decision-propose
    const decParams = { question: 'Ship?', options: ['Yes', 'No'], recommended: 'Yes', reason: 'Verified' }
    const directDec = await reg.map.get('superagent_decision_propose')!.execute(decParams, routerExec)
    const rootDec = await dispatcher.dispatch(routerCtx, { domain: 'team', action: 'decision-propose', params: decParams })
    expect(rootDec.ok && rootDec.kind === 'action').toBe(true)
    if (rootDec.ok && rootDec.kind === 'action') expect(rootDec.value).toEqual(directDec)

    // 5. team/route & team/split input validation parity (empty/missing returns structured error identically)
    const directRouteEmpty = await reg.map.get('superagent_route')!.execute({ items: [] }, routerExec)
    const rootRouteEmpty = await dispatcher.dispatch(routerCtx, { domain: 'team', action: 'route', params: { items: [] } })
    expect(rootRouteEmpty).toMatchObject({ ok: false, kind: 'error', error: JSON.stringify(directRouteEmpty) })

    const splitBadArgs = { trigger_id: 'tr-missing', title: 'T', scope: 'S', reason: 'R', asked: 'A and B', parts: [] }
    const directSplitBad = await reg.map.get('superagent_split')!.execute(splitBadArgs, routerExec)
    const rootSplitBad = await dispatcher.dispatch(routerCtx, { domain: 'team', action: 'split', params: splitBadArgs })
    expect(rootSplitBad).toMatchObject({ ok: false, kind: 'error', error: JSON.stringify(directSplitBad) })

    // 6. tool/request: refuses non-grantable boundary tool, grants valid non-boundary tool
    const directToolDenied = await reg.map.get('a2a_tool_request')!.execute({ name: 'subagent', why: 'nope' }, routerExec)
    const rootToolDenied = await dispatcher.dispatch(routerCtx, { domain: 'tool', action: 'request', params: { name: 'subagent', why: 'nope' } })
    expect(directToolDenied).toMatchObject({ ok: false, code: 'not-grantable' })
    expect(rootToolDenied).toMatchObject({ ok: false, kind: 'error', code: 'not-grantable', error: JSON.stringify(directToolDenied) })

    const directToolOk = await reg.map.get('a2a_tool_request')!.execute({ name: 'custom_plugin_tool', why: 'Inspect' }, routerExec)
    const rootToolOk = await dispatcher.dispatch(routerCtx, { domain: 'tool', action: 'request', params: { name: 'custom_plugin_tool', why: 'Inspect' } })
    expect(rootToolOk.ok && rootToolOk.kind === 'action').toBe(true)
    if (rootToolOk.ok && rootToolOk.kind === 'action') expect(rootToolOk.value).toEqual(directToolOk)

    // ActionJournal records exact canonical capability ids (never 'a2a').
    const recordedCaps = journalRows.map(r => r.capabilityId)
    expect(recordedCaps).toContain('superagent_read')
    expect(recordedCaps).toContain('superagent_reply')
    expect(recordedCaps).toContain('superagent_decision_propose')
    expect(recordedCaps).toContain('a2a_tool_request')
    expect(recordedCaps).not.toContain('a2a')
  })

  it('refuses non-router roles, ordinary sessions, and unauthenticated callers on all twelve actions with zero execution', async () => {
    const reg = makeRegistry()
    const fake = makeFakeRouterHost({ personReply: { text: 'ok', atMs: 1 } })
    registerSuperagentTools(reg.ctx as never, () => fake.host as never)
    const dispatcher = new A2aToolDispatcher()
    enrollTeamToolPilot(dispatcher, reg.lookup)

    const outsiders: Array<{ label: string; ctx: DispatchCallerContext; code: string }> = [
      { label: 'member', ctx: caller('member', 'session-member'), code: 'unauthorized' },
      { label: 'observer', ctx: caller('observer', 'session-observer'), code: 'unauthorized' },
      { label: 'builder', ctx: caller('builder', 'session-builder'), code: 'unauthorized' },
      { label: 'assistant', ctx: caller('assistant', 'session-assistant'), code: 'unauthorized' },
      { label: 'ordinary', ctx: caller(undefined, 'session-plain'), code: 'unauthorized' },
      { label: 'unauthenticated', ctx: { authenticated: false, role: 'router', executorSession: 'session-router' }, code: 'unauthenticated' },
    ]
    for (const { label, ctx, code } of outsiders) {
      for (const [domain, action] of TEAM_TOOL_PILOT_ACTIONS) {
        const out = await dispatcher.dispatch(ctx, { domain, action, params: {} })
        expect(out, `${label} ${domain}/${action}`).toMatchObject({ ok: false, kind: 'denied', code })
      }
    }
    expect(fake.calls).toEqual([])
  })

  it('serves role-filtered L1/L2/L3 help only to router and never executes business handlers during help', async () => {
    const reg = makeRegistry()
    const fake = makeFakeRouterHost({ personReply: { text: 'ok', atMs: 1 } })
    registerSuperagentTools(reg.ctx as never, () => fake.host as never)
    const dispatcher = new A2aToolDispatcher()
    enrollTeamToolPilot(dispatcher, reg.lookup)

    // Router sees both `team` and `tool` in L1, and L3 detail on `team/route` and `tool/request`.
    const routerL1 = await dispatcher.dispatch(caller('router', 'session-router'), { action: 'help' })
    expect(routerL1.ok && routerL1.kind === 'help').toBe(true)
    if (routerL1.ok && routerL1.kind === 'help') {
      const domains = (routerL1.value.domains as Array<{ domain: string }>).map(d => d.domain).sort()
      expect(domains).toEqual(['team', 'tool'])
    }
    const routeL3 = await dispatcher.dispatch(caller('router', 'session-router'), { domain: 'team', action: 'help', params: { action: 'route' } })
    expect(routeL3.ok && routeL3.kind === 'help').toBe(true)
    if (routeL3.ok && routeL3.kind === 'help') expect(JSON.stringify(routeL3.value)).toContain('items')

    // Non-routers see zero domains from S3e and get denied on `team/help` and `tool/help`.
    for (const [role, sid] of [['member', 'session-member'], ['observer', 'session-observer'], ['builder', 'session-builder'], ['assistant', 'session-assistant'], [undefined, 'session-plain']] as Array<[Role | undefined, string]>) {
      const l1 = await dispatcher.dispatch(caller(role, sid), { action: 'help' })
      expect(l1.ok && l1.kind === 'help').toBe(true)
      if (l1.ok && l1.kind === 'help') expect(l1.value.domains).toEqual([])
      expect(await dispatcher.dispatch(caller(role, sid), { domain: 'team', action: 'help' })).toMatchObject({ ok: false, kind: 'denied', code: 'denied' })
      expect(await dispatcher.dispatch(caller(role, sid), { domain: 'tool', action: 'help' })).toMatchObject({ ok: false, kind: 'denied', code: 'denied' })
    }
    expect(fake.calls).toEqual([])
  })
})
