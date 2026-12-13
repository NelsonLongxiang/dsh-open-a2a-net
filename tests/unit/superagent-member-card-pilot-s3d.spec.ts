// @vitest-environment node
/**
 * #909 Slice 3d (S3d) — `member` (`rules-propose`, `rules-apply`) and `card` (`cast`, `draft`, `queue`)
 * progressive-disclosure pilot tests.
 *
 * Verifies manifest alignment, real `registerSuperagentTools` description aliasing (off vs on),
 * positive root vs legacy equivalence (including D10 owner gate on `member/rules-apply` and
 * `assistantEventsSettle` on `card/cast`), strict role/block/unauthenticated refusals, role-filtered
 * L1/L2/L3 help (never executing business handlers), and canonical ActionJournal identity recording.
 */
import { describe, expect, it } from 'vitest'
import { ActionJournal } from '../../src/superagent/host/action-identity.ts'
import {
  enrollMemberCardPilot,
  MEMBER_CARD_ACTION_HELP,
  MEMBER_CARD_PILOT_ACTIONS,
  memberCardCapabilityId,
  type MemberCardKey,
} from '../../src/superagent/host/member-card-dispatch.ts'
import { createProgressiveDisclosure, PILOT_ALIASES } from '../../src/superagent/host/progressive-wiring.ts'
import type { Role } from '../../src/superagent/host/role-tools.ts'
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

function makeFakeHost(opts: { personReply?: { text: string; atMs: number } } = {}) {
  const calls: RecordedCall[] = []
  let personReply = opts.personReply
  const host = {
    routerSession: 'session-router',
    settings: { serves: undefined as { members: string[] } | undefined },
    structuredConsentEnabled: false,
    roleOf: (id: string) => (id === 'session-member' ? 'member' : id === 'session-observer' ? 'observer' : id === 'session-router' ? 'router' : undefined),
    isObserver: (id: string) => id === 'session-observer',
    personMessageOf: (_id: string) => personReply,
    proposeRules: (scope: string, by: string, value: unknown, reason: string) => {
      calls.push({ method: 'proposeRules', args: [scope, by, value, reason] })
      return { ok: true, scope, by, reason, state: 'pending' }
    },
    applyRules: (scope: string, by: string, person: unknown) => {
      calls.push({ method: 'applyRules', args: [scope, by, person] })
      return { ok: true, scope, by, applied: true }
    },
    castCard: (by: string, args: unknown) => {
      calls.push({ method: 'castCard', args: [by, args] })
      return { ok: true, id: 'cast-1', by, cast: args }
    },
    assistantEventsSettle: (by: string, text: string) => {
      calls.push({ method: 'assistantEventsSettle', args: [by, text] })
    },
    cardDraft: (by: string, args: unknown) => {
      calls.push({ method: 'cardDraft', args: [by, args] })
      return { ok: true, by, drafts: [], action: (args as { action?: string }).action ?? 'list' }
    },
    cardQueue: (by: string, args: unknown) => {
      calls.push({ method: 'cardQueue', args: [by, args] })
      return { ok: true, by, queued: [], releases: [], action: (args as { action?: string }).action ?? 'list' }
    },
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

describe('#909 S3d member & card pilot — manifest alignment & description aliasing', () => {
  it('aligns all five actions with A2A_TOOL_MANIFEST, PILOT_ALIASES, and ≤58-char legacy alias budgets', () => {
    expect(MEMBER_CARD_PILOT_ACTIONS).toHaveLength(5)
    for (const [domain, action] of MEMBER_CARD_PILOT_ACTIONS) {
      const entry = resolveCanonicalAction(domain, action)
      expect(entry, `${domain}/${action}`).toBeDefined()
      expect(entry!.wave).toBe('s4-team')
      expect(entry!.teamScoped).toBe(true)
      expect(entry!.peerContent).toBe('local')
      const capId = memberCardCapabilityId(domain, action)
      expect(capId).toBe(entry!.capabilityId)
      const alias = legacyAliasDescription(domain, action)
      expect(alias.length, capId).toBeLessThanOrEqual(A2A_BUDGETS.legacyAliasChars)
      expect(PILOT_ALIASES.get(capId)).toBe(alias)
      const help = MEMBER_CARD_ACTION_HELP[`${domain}/${action}` as MemberCardKey]
      expect(help.summary.length).toBeGreaterThan(10)
    }
    expect(() => memberCardCapabilityId('team', 'route')).toThrow(/not an S3d member\/card action/)
    expect(() => memberCardCapabilityId('card', 'nope')).toThrow(/not an S3d member\/card action/)
  })

  it('switch OFF keeps full descriptions unchanged; switch ON shortens all five to exact aliases without touching unenrolled tools', () => {
    const offReg = makeRegistry()
    const onReg = makeRegistry()
    const progressive = createProgressiveDisclosure()
    registerSuperagentTools(offReg.ctx as never, () => undefined)
    registerSuperagentTools(onReg.ctx as never, () => undefined, progressive.alias)

    const s3dNames = MEMBER_CARD_PILOT_ACTIONS.map(([d, a]) => memberCardCapabilityId(d, a))
    let totalBefore = 0
    let totalAfter = 0
    for (const [domain, action] of MEMBER_CARD_PILOT_ACTIONS) {
      const name = memberCardCapabilityId(domain, action)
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
      expect(s3dNames).not.toContain(untouched)
      expect(onReg.map.get(untouched)!.description).toBe(offReg.map.get(untouched)!.description)
    }
  })
})

describe('#909 S3d member & card pilot — equivalence, security boundaries, and help', () => {
  it('matches legacy execution on all five actions, preserving D10 owner gate and card/cast event settling', async () => {
    const reg = makeRegistry()
    const fake = makeFakeHost()
    registerSuperagentTools(reg.ctx as never, () => fake.host as never)
    const journalRows: Array<{ capabilityId: string; phase: string }> = []
    const journal = new ActionJournal({
      dir: '/virtual-journal',
      persistLine: (_file, line) => { journalRows.push(JSON.parse(line) as { capabilityId: string; phase: string }) },
    })
    const dispatcher = new A2aToolDispatcher({ journal })
    const enrolled = enrollMemberCardPilot(dispatcher, reg.lookup)
    expect(enrolled).toEqual([
      'a2a_member_rules_propose',
      'a2a_member_rules_apply',
      'a2a_card_cast',
      'a2a_card_draft',
      'a2a_card_queue',
    ])

    const memberCtx = caller('member', 'session-member')
    const observerCtx = caller('observer', 'session-observer')

    // 1. member/rules-propose equivalence
    const proposeParams = { role: 'Verifier', rules: [{ name: 'r1', text: 'Run full verify', enabled: true }], reason: 'Keep gate strict' }
    const directPropose = await reg.map.get('a2a_member_rules_propose')!.execute(proposeParams, { agent: { id: 'session-member' } })
    const rootPropose = await dispatcher.dispatch(memberCtx, { domain: 'member', action: 'rules-propose', params: proposeParams })
    expect(rootPropose.ok).toBe(true)
    if (rootPropose.ok && rootPropose.kind === 'action') {
      expect(rootPropose.value).toEqual(directPropose)
      expect(rootPropose.identity.capabilityId).toBe('a2a_member_rules_propose')
      expect(rootPropose.presentationMeta).toMatchObject({ a2aPeerContent: false })
    }

    // 2. member/rules-apply preserves D10 not-the-owner refusal before owner reply, then succeeds after owner reply
    const directApplyRefused = await reg.map.get('a2a_member_rules_apply')!.execute({}, { agent: { id: 'session-member' } })
    const rootApplyRefused = await dispatcher.dispatch(memberCtx, { domain: 'member', action: 'rules-apply', params: {} })
    expect(directApplyRefused).toMatchObject({ ok: false, code: 'not-the-owner' })
    expect(rootApplyRefused).toMatchObject({ ok: false, kind: 'error', code: 'not-the-owner', error: JSON.stringify(directApplyRefused) })
    fake.setPersonReply({ text: '同意修改', atMs: 1_700_000_000_000 })
    const directApplyOk = await reg.map.get('a2a_member_rules_apply')!.execute({}, { agent: { id: 'session-member' } })
    const rootApplyOk = await dispatcher.dispatch(memberCtx, { domain: 'member', action: 'rules-apply', params: {} })
    expect(rootApplyOk.ok).toBe(true)
    if (rootApplyOk.ok && rootApplyOk.kind === 'action') {
      expect(rootApplyOk.value).toEqual(directApplyOk)
      expect(rootApplyOk.value).toMatchObject({ ok: true, applied: true })
    }

    // 3. card/cast equivalence (including assistantEventsSettle side effect)
    fake.calls.length = 0
    const castParams = { session_id: 'session-member', template_id: 'tpl-1', reason: 'Checklist [助理事件 ev-1]', basis: 'ticket:t-12345678', mode: 'queue' }
    const rootCast = await dispatcher.dispatch(observerCtx, { domain: 'card', action: 'cast', params: castParams })
    expect(rootCast.ok).toBe(true)
    if (rootCast.ok && rootCast.kind === 'action') {
      expect(rootCast.value).toMatchObject({ ok: true, id: 'cast-1', by: 'session-observer' })
      expect(rootCast.identity.capabilityId).toBe('a2a_card_cast')
    }
    expect(fake.calls.map(c => c.method)).toEqual(['castCard', 'assistantEventsSettle'])

    // 4. card/draft equivalence
    const draftParams = { action: 'list' }
    const directDraft = await reg.map.get('a2a_card_draft')!.execute(draftParams, { agent: { id: 'session-observer' } })
    const rootDraft = await dispatcher.dispatch(observerCtx, { domain: 'card', action: 'draft', params: draftParams })
    expect(rootDraft.ok).toBe(true)
    if (rootDraft.ok && rootDraft.kind === 'action') expect(rootDraft.value).toEqual(directDraft)

    // 5. card/queue equivalence
    const queueParams = { action: 'list', state: 'waiting' }
    const directQueue = await reg.map.get('a2a_card_queue')!.execute(queueParams, { agent: { id: 'session-observer' } })
    const rootQueue = await dispatcher.dispatch(observerCtx, { domain: 'card', action: 'queue', params: queueParams })
    expect(rootQueue.ok).toBe(true)
    if (rootQueue.ok && rootQueue.kind === 'action') expect(rootQueue.value).toEqual(directQueue)

    // ActionJournal records exact canonical capability ids (never the outer root name 'a2a').
    const recordedCaps = journalRows.map(row => row.capabilityId)
    expect(recordedCaps).toContain('a2a_member_rules_propose')
    expect(recordedCaps).toContain('a2a_member_rules_apply')
    expect(recordedCaps).toContain('a2a_card_cast')
    expect(recordedCaps).toContain('a2a_card_draft')
    expect(recordedCaps).toContain('a2a_card_queue')
    expect(recordedCaps).not.toContain('a2a')
  })

  it('refuses cross-role, ordinary, unauthenticated, and owner-blocked calls with zero handler execution; observer calling member/* gets exact legacy not-member parity', async () => {
    const reg = makeRegistry()
    const fake = makeFakeHost({ personReply: { text: 'ok', atMs: 1 } })
    registerSuperagentTools(reg.ctx as never, () => fake.host as never)
    const dispatcher = new A2aToolDispatcher()
    enrollMemberCardPilot(dispatcher, reg.lookup)

    // Member CANNOT call any card/* action.
    for (const action of ['cast', 'draft', 'queue'] as const) {
      const out = await dispatcher.dispatch(caller('member', 'session-member'), { domain: 'card', action, params: {} })
      expect(out, `member card/${action}`).toMatchObject({ ok: false, kind: 'denied', code: 'unauthorized' })
    }

    // Router, builder, assistant, ordinary (no role), and unauthenticated CANNOT call any of the 5 actions.
    const outsiders: Array<{ label: string; ctx: DispatchCallerContext; code: string }> = [
      { label: 'router', ctx: caller('router', 'session-router'), code: 'unauthorized' },
      { label: 'builder', ctx: caller('builder', 'session-builder'), code: 'unauthorized' },
      { label: 'assistant', ctx: caller('assistant', 'session-assistant'), code: 'unauthorized' },
      { label: 'ordinary', ctx: caller(undefined, 'session-plain'), code: 'unauthorized' },
      { label: 'unauthenticated', ctx: { authenticated: false, role: 'observer', executorSession: 'session-observer' }, code: 'unauthenticated' },
    ]
    for (const { label, ctx, code } of outsiders) {
      for (const [domain, action] of MEMBER_CARD_PILOT_ACTIONS) {
        const out = await dispatcher.dispatch(ctx, { domain, action, params: {} })
        expect(out, `${label} ${domain}/${action}`).toMatchObject({ ok: false, kind: 'denied', code })
      }
    }

    // Zero host mutations occurred across every refused call above!
    expect(fake.calls).toEqual([])

    // Observer calling member/rules-propose reaches the legacy handler's exact inner `not-member` refusal (parity with legacy tool).
    const directObsMember = await reg.map.get('a2a_member_rules_propose')!.execute({ rules: [], reason: 'r' }, { agent: { id: 'session-observer' } })
    const rootObsMember = await dispatcher.dispatch(caller('observer', 'session-observer'), { domain: 'member', action: 'rules-propose', params: { rules: [], reason: 'r' } })
    expect(directObsMember).toMatchObject({ ok: false, code: 'not-member' })
    expect(rootObsMember).toMatchObject({ ok: false, kind: 'error', code: 'not-member', error: JSON.stringify(directObsMember) })
    expect(fake.calls).toEqual([])
  })

  it('serves role-filtered L1/L2/L3 help and never executes business handlers during help', async () => {
    const reg = makeRegistry()
    const fake = makeFakeHost({ personReply: { text: 'ok', atMs: 1 } })
    registerSuperagentTools(reg.ctx as never, () => fake.host as never)
    const dispatcher = new A2aToolDispatcher()
    enrollMemberCardPilot(dispatcher, reg.lookup)

    // Member sees `member` domain in L1 help, NEVER `card`.
    const memberL1 = await dispatcher.dispatch(caller('member', 'session-member'), { action: 'help' })
    expect(memberL1.ok && memberL1.kind === 'help').toBe(true)
    if (memberL1.ok && memberL1.kind === 'help') {
      const domains = (memberL1.value.domains as Array<{ domain: string }>).map(d => d.domain)
      expect(domains).toEqual(['member'])
    }
    const memberCardHelp = await dispatcher.dispatch(caller('member', 'session-member'), { domain: 'card', action: 'help' })
    expect(memberCardHelp).toMatchObject({ ok: false, kind: 'denied', code: 'denied' })

    // Observer sees both `member` and `card` in L1, and L2/L3 detail on `card/cast`.
    const observerL1 = await dispatcher.dispatch(caller('observer', 'session-observer'), { action: 'help' })
    expect(observerL1.ok && observerL1.kind === 'help').toBe(true)
    if (observerL1.ok && observerL1.kind === 'help') {
      const domains = (observerL1.value.domains as Array<{ domain: string }>).map(d => d.domain).sort()
      expect(domains).toEqual(['card', 'member'])
    }
    const castL3 = await dispatcher.dispatch(caller('observer', 'session-observer'), { domain: 'card', action: 'help', params: { action: 'cast' } })
    expect(castL3.ok && castL3.kind === 'help').toBe(true)
    if (castL3.ok && castL3.kind === 'help') {
      expect(JSON.stringify(castL3.value)).toContain('template_id')
      expect(JSON.stringify(castL3.value)).toContain('observerCast')
    }

    // Router / builder / ordinary see zero domains from S3d.
    for (const [role, sid] of [['router', 'session-router'], ['builder', 'session-builder'], [undefined, 'session-plain']] as Array<[Role | undefined, string]>) {
      const l1 = await dispatcher.dispatch(caller(role, sid), { action: 'help' })
      expect(l1.ok && l1.kind === 'help').toBe(true)
      if (l1.ok && l1.kind === 'help') expect(l1.value.domains).toEqual([])
    }

    // Help calls NEVER trigger any business handler execution!
    expect(fake.calls).toEqual([])
  })
})
