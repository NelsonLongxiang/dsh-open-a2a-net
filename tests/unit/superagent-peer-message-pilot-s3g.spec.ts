// @vitest-environment node
/**
 * #909 Slice 3g (S3g) — `team/peer-message` (`a2a_team_message`) on `A2aToolDispatcher`.
 *
 * Verifies:
 *  - `s4-team` reaches 18/18 coverage (43/48 manifest actions wired; exact 5 `s5-high-risk` actions remain);
 *  - switch OFF preserves full `a2a_team_message` description; switch ON shortens it to the ≤58-char alias without
 *    touching unenrolled `s5-high-risk` tools;
 *  - exact execution equivalence for both send and `status=true` lookup, `local` peerContent, and canonical journal IDs;
 *  - strict parity with `RoleTools.guard` for `peerMessageOf` AND own-session (`executorSession === authoritySession`)
 *    across guard, root dispatch, and `help` visibility (subagents never inherit peer-message authority).
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { createScope } from '@deepseek-ai/dsh-scope'
import { ActionJournal } from '../../src/superagent/host/action-identity.ts'
import {
  enrollPeerMessagePilot,
  PEER_MESSAGE_ACTION_HELP,
  PEER_MESSAGE_PILOT_ACTIONS,
  peerMessageCapabilityId,
} from '../../src/superagent/host/peer-message-dispatch.ts'
import { createProgressiveDisclosure, PILOT_ALIASES } from '../../src/superagent/host/progressive-wiring.ts'
import { RoleTools, type Role, type RoleAgent } from '../../src/superagent/host/role-tools.ts'
import { A2aToolDispatcher, type DispatchCallerContext } from '../../src/superagent/host/tool-dispatch.ts'
import {
  A2A_BUDGETS,
  A2A_TOOL_MANIFEST,
  legacyAliasDescription,
  resolveCanonicalAction,
} from '../../src/superagent/host/tool-manifest.ts'
import { registerSuperagentTools } from '../../src/superagent/host/tools.ts'
import type { RegisteredLegacyTool } from '../../src/superagent/host/ticket-dispatch.ts'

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

function makeFakeHost(roles: Record<string, Role | undefined> = { 'session-member': 'member', 'session-observer': 'observer' }) {
  const calls: Array<{ session: string; args: Record<string, unknown>; statusOnly: boolean }> = []
  return {
    calls,
    host: {
      roleOf: (session: string) => roles[session],
      teamMessage: async (session: string, args: Record<string, unknown>, statusOnly: boolean) => {
        calls.push({ session, args, statusOnly })
        if (statusOnly) {
          return { ok: true, status: 'queued', message_id: args.message_id, to: args.to, attempts: 1 }
        }
        return { ok: true, queued: true, message_id: args.message_id, to: args.to, ticket_id: args.ticket_id ?? 'tk-1' }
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

describe('#909 S3g team/peer-message — manifest accounting, budgets, and switch discipline', () => {
  it('completes s4-team (18/18) and leaves exactly the 5 s5-high-risk actions unenrolled (43/48 wired)', () => {
    expect(PEER_MESSAGE_PILOT_ACTIONS).toEqual([['team', 'peer-message']])
    const entry = resolveCanonicalAction('team', 'peer-message')
    expect(entry).toBeDefined()
    expect(entry!.capabilityId).toBe('a2a_team_message')
    expect(entry!.wave).toBe('s4-team')
    expect(entry!.peerContent).toBe('local')
    expect(entry!.teamScoped).toBe(true)
    expect(peerMessageCapabilityId('team', 'peer-message')).toBe('a2a_team_message')
    expect(() => peerMessageCapabilityId('outbound', 'request')).toThrow(/not an S3g peer-message action/)
    expect(() => peerMessageCapabilityId('team', 'read')).toThrow(/not an S3g peer-message action/)

    const help = PEER_MESSAGE_ACTION_HELP['team/peer-message']
    expect(help.summary.length).toBeGreaterThan(10)
    expect(JSON.stringify(help).length).toBeLessThanOrEqual(A2A_BUDGETS.helpActionChars)

    const s1Blueprint = A2A_TOOL_MANIFEST.filter(e => e.wave === 's1-blueprint')
    expect(s1Blueprint).toHaveLength(3)
    const wiredCapabilities = new Set<string>([
      ...PILOT_ALIASES.keys(),
      ...s1Blueprint.map(e => e.capabilityId),
    ])
    expect(wiredCapabilities.size).toBe(43)

    const s4Team = A2A_TOOL_MANIFEST.filter(e => e.wave === 's4-team')
    expect(s4Team).toHaveLength(18)
    for (const item of s4Team) {
      expect(wiredCapabilities.has(item.capabilityId), `${item.domain}/${item.action}`).toBe(true)
    }

    const remaining = A2A_TOOL_MANIFEST.filter(e => !wiredCapabilities.has(e.capabilityId))
    expect(remaining.map(e => `${e.domain}/${e.action}`).sort()).toEqual([
      'decision/decide',
      'decision/propose',
      'file/send',
      'network/route',
      'outbound/request',
    ])
    expect(remaining.every(e => e.wave === 's5-high-risk')).toBe(true)
  })

  it('switch OFF keeps full description unchanged; switch ON shortens a2a_team_message without touching s5-high-risk tools', () => {
    const offReg = makeRegistry()
    const onReg = makeRegistry()
    const progressive = createProgressiveDisclosure()
    registerSuperagentTools(offReg.ctx as never, () => undefined)
    registerSuperagentTools(onReg.ctx as never, () => undefined, progressive.alias)

    const offDesc = offReg.map.get('a2a_team_message')!.description
    const onDesc = onReg.map.get('a2a_team_message')!.description
    expect(offDesc.startsWith('Legacy alias:')).toBe(false)
    expect(onDesc).toBe(legacyAliasDescription('team', 'peer-message'))
    expect(onDesc.length).toBeLessThanOrEqual(A2A_BUDGETS.legacyAliasChars)
    expect(onDesc.length).toBeLessThan(offDesc.length * 0.4)

    for (const untouched of ['a2a_decision_propose', 'a2a_decision_decide', 'a2a_outbound_request']) {
      expect(onReg.map.get(untouched)!.description).toBe(offReg.map.get(untouched)!.description)
    }
  })
})

describe('#909 S3g team/peer-message — equivalence, own-session gate, and real RoleTools wiring', () => {
  it('matches legacy execution on send and status=true, records canonical journal id, and enforces peerMessage + ownSession', async () => {
    const reg = makeRegistry()
    const fake = makeFakeHost()
    registerSuperagentTools(reg.ctx as never, () => fake.host as never)
    const journalRows: Array<{ capabilityId: string; phase: string }> = []
    const journal = new ActionJournal({
      dir: '/virtual-journal',
      persistLine: (_file, line) => { journalRows.push(JSON.parse(line) as { capabilityId: string; phase: string }) },
    })
    const dispatcher = new A2aToolDispatcher({ journal })
    expect(enrollPeerMessagePilot(dispatcher, reg.lookup)).toEqual(['team/peer-message'])

    const sendParams = { to: 'session-mate', ticket_id: 'tk-9', message_id: 'pm-1', text: 'check PR diff' }
    const directSend = await reg.map.get('a2a_team_message')!.execute(sendParams, { agent: { id: 'session-member' } })
    const memberGranted = caller('member', 'session-member', { peerMessage: true })
    const rootSend = await dispatcher.dispatch(memberGranted, { domain: 'team', action: 'peer-message', params: sendParams })
    expect(rootSend.ok && rootSend.kind === 'action').toBe(true)
    if (rootSend.ok && rootSend.kind === 'action') {
      expect(rootSend.value).toEqual(directSend)
      expect(rootSend.identity.capabilityId).toBe('a2a_team_message')
      expect(rootSend.presentationMeta.a2aPeerContent).toBe(false)
      expect(rootSend.presentationMeta.kind).toBe('other')
    }

    const statusParams = { to: 'session-mate', message_id: 'pm-1', status: true }
    const directStatus = await reg.map.get('a2a_team_message')!.execute(statusParams, { agent: { id: 'session-member' } })
    const rootStatus = await dispatcher.dispatch(memberGranted, { domain: 'team', action: 'peer-message', params: statusParams })
    expect(rootStatus.ok && rootStatus.kind === 'action').toBe(true)
    if (rootStatus.ok && rootStatus.kind === 'action') {
      expect(rootStatus.value).toEqual(directStatus)
      expect(rootStatus.presentationMeta.kind).toBe('read')
    }

    expect(journalRows.length).toBeGreaterThanOrEqual(4)
    expect(journalRows.every(r => r.capabilityId === 'a2a_team_message')).toBe(true)

    // Ungranted member -> refused, hidden in help, handler not invoked.
    const callsBefore = fake.calls.length
    const memberDenied = caller('member', 'session-member', { peerMessage: false })
    const deniedRes = await dispatcher.dispatch(memberDenied, { domain: 'team', action: 'peer-message', params: sendParams })
    expect(deniedRes).toMatchObject({ ok: false, code: 'unauthorized', error: '[superagent] not-granted' })
    const deniedHelp = await dispatcher.dispatch(memberDenied, { domain: 'team', action: 'help' })
    expect(deniedHelp.ok).toBe(false)

    // Subagent inheriting a granted member's authority (executorSession !== authoritySession) -> refused & hidden.
    const subagentCtx = caller('member', 'session-subagent', { authoritySession: 'session-member', peerMessage: true })
    const subagentRes = await dispatcher.dispatch(subagentCtx, { domain: 'team', action: 'peer-message', params: sendParams })
    expect(subagentRes).toMatchObject({ ok: false, code: 'unauthorized', error: '[superagent] not-granted' })
    const subagentHelp = await dispatcher.dispatch(subagentCtx, { domain: 'team', action: 'peer-message', params: { help: true } })
    expect(subagentHelp.ok).toBe(false)

    // Non-member/non-observer roles and ordinary sessions -> refused even with peerMessage=true.
    for (const [role, sid] of [['router', 'r1'], ['builder', 'b1'], ['assistant', 'a1'], [undefined, 'p1']] as const) {
      const ctx = caller(role, sid, { peerMessage: true })
      const res = await dispatcher.dispatch(ctx, { domain: 'team', action: 'peer-message', params: sendParams })
      expect(res, String(role)).toMatchObject({ ok: false, code: 'unauthorized', error: '[superagent] not-granted' })
      expect(dispatcher.visibleActionCount(ctx), String(role)).toBe(0)
    }

    // Unauthenticated caller -> refused.
    const unauth = await dispatcher.dispatch({ authenticated: false }, { domain: 'team', action: 'peer-message', params: sendParams })
    expect(unauth).toMatchObject({ ok: false, code: 'unauthenticated' })
    expect(fake.calls.length).toBe(callsBefore)

    // Observer with peerMessage=true passes guard/dispatcher (matching RoleTools.guard) and delegates to legacy execute,
    // which returns `{ ok: false, code: 'not-granted' }` (surfaced as `kind: 'error', code: 'not-granted'`).
    const observerGranted = caller('observer', 'session-observer', { peerMessage: true })
    const directObs = await reg.map.get('a2a_team_message')!.execute(sendParams, { agent: { id: 'session-observer' } })
    expect(directObs).toEqual({ ok: false, code: 'not-granted' })
    const rootObs = await dispatcher.dispatch(observerGranted, { domain: 'team', action: 'peer-message', params: sendParams })
    expect(rootObs).toMatchObject({ ok: false, kind: 'error', code: 'not-granted' })
  })

  it('matches RoleTools.guard, dispatchContextOf, root execution, and help visibility through real createProgressiveDisclosure wiring', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const fake = makeFakeHost({ m1: 'member', m2: 'member', o1: 'observer', r1: 'router' })
    const progressive = createProgressiveDisclosure()
    registerSuperagentTools(ctx, () => fake.host as never, progressive.alias)

    const presetKey = {}
    createScope(ctx, presetKey)
    const rolesMap: Record<string, Role | undefined> = { m1: 'member', m2: 'member', o1: 'observer', r1: 'router' }
    const agents = new Map<string, RoleAgent & { ctx: Context }>()
    const makeAgent = (id: string, parentSession?: string) => {
      const agent = {
        id,
        ...(parentSession !== undefined ? { session: { header: { parentSession } } } : {}),
      } as { id: string; session?: { header?: { parentSession?: string } }; ctx?: Context }
      const scope = createScope(ctx, agent, { parent: presetKey })
      agent.ctx = Object.create(scope.ctx, { tools: { value: scope.ctx.get('tools') } }) as Context
      const full = agent as unknown as RoleAgent & { ctx: Context }
      agents.set(id, full)
      return full
    }
    const m1 = makeAgent('m1')
    const m1Sub = makeAgent('m1-sub', 'm1')
    const m2 = makeAgent('m2')
    const o1 = makeAgent('o1')
    const r1 = makeAgent('r1')

    const roles = new RoleTools({
      progressive: progressive.roleHooks,
      roleOf: id => rolesMap[id],
      peerMessageOf: id => id === 'm1',
      agentOf: id => agents.get(id),
      logger: { warn: () => {} },
    })
    const finished = progressive.finish(ctx, roles, () => {})
    expect(finished.rootRegistered).toBe(true)
    expect(finished.enrolled).toContain('a2a_team_message')
    for (const agent of agents.values()) roles.sync(agent)

    // dispatchContextOf carries peerMessage ONLY for m1's own session, never m1Sub or m2.
    expect(roles.dispatchContextOf(m1).peerMessage).toBe(true)
    expect(roles.dispatchContextOf(m1Sub).peerMessage).toBe(false)
    expect(roles.dispatchContextOf(m2).peerMessage).toBe(false)
    expect(roles.dispatchContextOf(o1).peerMessage).toBe(false)
    expect(roles.dispatchContextOf(r1).peerMessage).toBe(false)

    // Guard parity between `a2a team/peer-message` and `a2a_team_message` for every agent including subagent.
    const rootCallArgs = { domain: 'team', action: 'peer-message', params: { to: 'm2', message_id: 'pm-live', text: 'hi' } }
    for (const agent of [m1, m1Sub, m2, o1, r1]) {
      expect(roles.guard('a2a', agent, rootCallArgs), String(agent.id)).toBe(roles.guard('a2a_team_message', agent, rootCallArgs.params))
    }
    expect(roles.guard('a2a', m1, rootCallArgs)).toBeUndefined()
    expect(roles.guard('a2a', m1Sub, rootCallArgs)).toBe('[superagent] not-granted')
    expect(roles.guard('a2a', m2, rootCallArgs)).toBe('[superagent] not-granted')

    const rootTool = ctx.tools.get('a2a') as unknown as {
      execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>>
      output: { presentationMeta: (args: unknown, value: unknown) => Record<string, unknown> }
    }

    // m1 sees team/peer-message in help and succeeds through the root tool.
    const m1Help = await rootTool.execute({ domain: 'team', action: 'help' }, { agent: m1 })
    expect(m1Help.ok).toBe(true)
    expect(JSON.stringify(m1Help)).toContain('peer-message')

    const m1Exec = await rootTool.execute(rootCallArgs, { agent: m1 })
    expect(m1Exec).toMatchObject({ ok: true, queued: true, message_id: 'pm-live', to: 'm2' })
    expect(rootTool.output.presentationMeta(rootCallArgs, m1Exec)).toEqual({ a2aPeerContent: false, a2aOutboundBody: false })

    // Subagent of m1 does NOT see team/peer-message in help and is refused on root dispatch.
    const subHelp = await rootTool.execute({ domain: 'team', action: 'help' }, { agent: m1Sub })
    expect(JSON.stringify(subHelp)).not.toContain('peer-message')
    const subExec = await rootTool.execute(rootCallArgs, { agent: m1Sub })
    expect(subExec).toMatchObject({ ok: false, code: 'unauthorized', error: '[superagent] not-granted' })

    // Ungranted member m2 does NOT see team/peer-message in help and is refused on root dispatch.
    const m2Help = await rootTool.execute({ domain: 'team', action: 'help' }, { agent: m2 })
    expect(JSON.stringify(m2Help)).not.toContain('peer-message')
    const m2Exec = await rootTool.execute(rootCallArgs, { agent: m2 })
    expect(m2Exec).toMatchObject({ ok: false, code: 'unauthorized', error: '[superagent] not-granted' })
  })
})
