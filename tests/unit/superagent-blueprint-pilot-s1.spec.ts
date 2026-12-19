// @vitest-environment node
/**
 * #909 Slice 1 (S1) — `blueprint` pilot domain progressive-disclosure tests.
 *
 * Verifies ADR §4.3 acceptance criteria against the real `registerBuilderTools` / `createBlueprintHandlers` /
 * `enrollBlueprintPilot` / `A2aToolDispatcher` stack:
 * 1. New vs legacy equivalence (`propose`, `apply` D10 & structured-consent, `withdraw`, plus refusal codes);
 * 2. Role-filtered L1/L2/L3 `help` (all 21 ops) & zero leakage to non-builder roles;
 * 3. `help` never executes business side effects;
 * 4. Payload budget: root definition ≤160 chars / ≤700 B, legacy alias descriptions ≤58 chars, >90% description drop;
 * 5. Default invariance & fallback safety when `progressiveDisclosure` is false/omitted;
 * 6. Canonical `ActionIdentity` + durable `ActionJournal` recording & capability blocking (`superagent_blueprint_*` or `blueprint/*`).
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ActionJournal } from '../../src/superagent/host/action-identity.ts'
import { BLUEPRINT_ACTION_HELP, BLUEPRINT_PROPOSE_OPS_HELP } from '../../src/superagent/host/blueprint-dispatch.ts'
import {
  BLUEPRINT_LEGACY_FULL_DESCRIPTIONS,
  registerBuilderTools,
  type BlueprintDeps,
  type InventoryInput,
} from '../../src/superagent/host/builder-tools.ts'
import { StructuredConsentGate } from '../../src/superagent/host/consent-gate.ts'
import type { StaffingChange, StaffingEntry, StaffingExecutor } from '../../src/superagent/host/staffing.ts'
import { A2aToolDispatcher, type DispatchCallerContext } from '../../src/superagent/host/tool-dispatch.ts'
import { A2A_BUDGETS, A2A_ROOT_TOOL_DEFINITION, legacyAliasDescription } from '../../src/superagent/host/tool-manifest.ts'

interface RegisteredTool {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, { readonly description?: string }>
  readonly execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<Record<string, unknown>>
}

function makeFakeStaffing() {
  const entries = new Map<string, StaffingEntry>()
  const counts = { submit: 0, agree: 0, withdraw: 0 }
  const executor = {
    submit: async (change: StaffingChange) => {
      counts.submit += 1
      if (change.targetHost === 'wrong@host') {
        return { ok: false as const, code: 'wrong-host', error: 'blueprint targets a different host' }
      }
      const entry: StaffingEntry = {
        id: change.id,
        at: '2026-12-07T00:00:00.000Z',
        source: change.source,
        by: change.by,
        summary: change.summary,
        ...(change.targetHost !== undefined ? { targetHost: change.targetHost } : {}),
        ops: change.ops,
        state: 'awaiting',
        cards: {},
        steps: change.ops.map(o => ({ op: o.op, state: 'pending' as const })),
      }
      entries.set(entry.id, entry)
      return { ok: true as const, entry }
    },
    get: (id: string) => entries.get(id),
    agree: async (id: string, _via: string) => {
      counts.agree += 1
      const cur = entries.get(id)
      if (!cur) return { ok: false as const, code: 'no-blueprint', error: 'missing' }
      const done: StaffingEntry = { ...cur, state: 'applied', steps: cur.steps.map(s => ({ ...s, state: 'done' as const })) }
      entries.set(id, done)
      return { ok: true as const, entry: done }
    },
    withdraw: (id: string, session: string) => {
      counts.withdraw += 1
      const cur = entries.get(id)
      if (!cur || cur.by.session !== session) return { ok: false as const, code: 'no-blueprint', error: 'not yours' }
      if (cur.state !== 'awaiting') return { ok: false as const, code: 'not-awaiting', error: `already ${cur.state}` }
      entries.set(id, { ...cur, state: 'withdrawn' })
      return { ok: true as const }
    },
  } as unknown as StaffingExecutor
  return { executor, entries, counts }
}

const emptyInventory = (): InventoryInput => ({
  teams: [],
  sessions: [],
  nameOf: id => id,
  presetOf: () => undefined,
  staffing: [],
})

function setupBuilderEnv(opts: { progressiveDisclosure?: boolean; structuredConsent?: boolean; journalDir?: string } = {}) {
  const tools = new Map<string, RegisteredTool>()
  const fake = makeFakeStaffing()
  const personMessages = new Map<string, { id: string; atMs: number; text: string }>()
  const consentGate = opts.structuredConsent ? new StructuredConsentGate(() => new Date('2026-12-07T00:05:00.000Z')) : undefined
  const journal = opts.journalDir !== undefined ? new ActionJournal({ dir: opts.journalDir, now: () => '2026-12-07T00:01:00.000Z' }) : undefined
  const dispatcher = new A2aToolDispatcher({ journal })
  const blueprints: BlueprintDeps = {
    staffing: () => fake.executor,
    personMessage: sid => personMessages.get(sid),
    teamRules: () => undefined,
    ...(opts.structuredConsent ? { structuredConsent: true, consentGate } : {}),
  }
  const ctx = {
    tools: {
      register: (tool: RegisteredTool) => { tools.set(tool.name, tool) },
    },
  } as never
  registerBuilderTools(
    ctx,
    sid => sid === 'session-builder',
    emptyInventory,
    blueprints,
    opts.progressiveDisclosure ? { progressiveDisclosure: true, dispatcher } : undefined,
  )
  return { tools, fake, personMessages, consentGate, journal, dispatcher }
}

const builderCtx = (extra: Partial<DispatchCallerContext> = {}): DispatchCallerContext => ({
  authenticated: true,
  executorSession: 'session-builder',
  authoritySession: 'session-builder',
  role: 'builder',
  agent: { id: 'session-builder' },
  ...extra,
})

describe('#909 S1 blueprint pilot progressive disclosure', () => {
  it('enforces exact canonical vs legacy equivalence for propose, D10 apply, withdraw, and refusals', async () => {
    const { tools, fake, personMessages, dispatcher } = setupBuilderEnv({ progressiveDisclosure: true })
    const legacyPropose = tools.get('superagent_blueprint_propose')!
    const legacyApply = tools.get('superagent_blueprint_apply')!
    const legacyWithdraw = tools.get('superagent_blueprint_withdraw')!

    const ops = [{ op: 'network.peer.add', params: { url: 'http://127.0.0.1:8080' } }]
    // 1. Propose via canonical `a2a blueprint/propose` AND via legacy `superagent_blueprint_propose`
    const canonProp = await dispatcher.dispatch(builderCtx(), {
      domain: 'blueprint',
      action: 'propose',
      params: { summary: 'Add peer via canonical', targetHost: 'team@01234567', ops },
    })
    expect(canonProp.ok).toBe(true)
    if (!canonProp.ok || canonProp.kind !== 'action') throw new Error('expected action outcome')
    const canonPropVal = canonProp.value as { ok: boolean; id: string; state: string; diff: string }
    expect(canonPropVal.ok).toBe(true)
    expect(canonPropVal.state).toBe('awaiting')
    expect(canonProp.presentationMeta).toMatchObject({ card: 'generic', title: 'blueprint (propose)' })

    const legPropVal = await legacyPropose.execute(
      { summary: 'Add peer via legacy', targetHost: 'team@01234567', ops },
      { agent: { id: 'session-builder' } },
    ) as { ok: boolean; id: string; state: string; diff: string }
    expect(legPropVal.ok).toBe(true)
    expect(legPropVal.diff).toBe(canonPropVal.diff)

    // 2. D10 guard: apply before owner message is refused identically (`not-the-owner`) on BOTH paths
    const canonNoOwner = await dispatcher.dispatch(builderCtx(), { domain: 'blueprint', action: 'apply', params: { id: canonPropVal.id } })
    const legNoOwner = await legacyApply.execute({ id: legPropVal.id }, { agent: { id: 'session-builder' } })
    expect(canonNoOwner.ok).toBe(false)
    if (canonNoOwner.ok) throw new Error('expected refusal')
    expect(canonNoOwner.code).toBe('not-the-owner')
    expect((legNoOwner as { ok: boolean; code: string }).code).toBe('not-the-owner')

    // Stale owner message (older than proposal) is refused identically (`not-yet`)
    personMessages.set('session-builder', { id: 'm-old', atMs: Date.parse('2026-12-06T23:59:00.000Z'), text: 'old' })
    const canonStale = await dispatcher.dispatch(builderCtx(), { domain: 'blueprint', action: 'apply', params: { id: canonPropVal.id } })
    const legStale = await legacyApply.execute({ id: legPropVal.id }, { agent: { id: 'session-builder' } })
    expect(!canonStale.ok && canonStale.code).toBe('not-yet')
    expect((legStale as { code: string }).code).toBe('not-yet')

    // Fresh owner message unlocks BOTH paths equally
    personMessages.set('session-builder', { id: 'm-fresh', atMs: Date.parse('2026-12-07T00:05:00.000Z'), text: '同意执行' })
    const canonApplied = await dispatcher.dispatch(builderCtx(), { domain: 'blueprint', action: 'apply', params: { id: canonPropVal.id } })
    const legApplied = await legacyApply.execute({ id: legPropVal.id }, { agent: { id: 'session-builder' } })
    expect(canonApplied.ok && canonApplied.kind === 'action').toBe(true)
    expect(((canonApplied as { value: { ok: boolean; state: string } }).value)).toMatchObject({ ok: true, state: 'applied' })
    expect(legApplied).toMatchObject({ ok: true, state: 'applied' })

    // 3. Withdraw equivalence (both canonical and legacy)
    const p2 = await dispatcher.dispatch(builderCtx(), { domain: 'blueprint', action: 'propose', params: { summary: 'Temp', ops } })
    const id2 = ((p2 as { value: { id: string } }).value).id
    const withdrawn = await dispatcher.dispatch(builderCtx(), { domain: 'blueprint', action: 'withdraw', params: { id: id2 } })
    expect((withdrawn as { value: { ok: boolean; id: string } }).value).toEqual({ ok: true, id: id2 })
    expect(fake.entries.get(id2)?.state).toBe('withdrawn')

    const p3 = await legacyPropose.execute({ summary: 'Temp legacy', ops }, { agent: { id: 'session-builder' } }) as { id: string }
    const withdrawnLeg = await legacyWithdraw.execute({ id: p3.id }, { agent: { id: 'session-builder' } })
    expect(withdrawnLeg).toEqual({ ok: true, id: p3.id })

    // Wrong-host refusal equivalence
    const badCanon = await dispatcher.dispatch(builderCtx(), { domain: 'blueprint', action: 'propose', params: { summary: 'Bad host', targetHost: 'wrong@host', ops } })
    const badLeg = await legacyPropose.execute({ summary: 'Bad host', targetHost: 'wrong@host', ops }, { agent: { id: 'session-builder' } })
    expect(!badCanon.ok && badCanon.code).toBe('wrong-host')
    expect(badLeg).toMatchObject({ ok: false, code: 'wrong-host' })
  })

  it('supports structured content-hash consent identically through canonical blueprint/propose + apply', async () => {
    const { consentGate, dispatcher } = setupBuilderEnv({ progressiveDisclosure: true, structuredConsent: true })
    const prop = await dispatcher.dispatch(builderCtx(), {
      domain: 'blueprint',
      action: 'propose',
      params: { summary: 'Structured', ops: [{ op: 'canvas.create', params: { canvas: 'plain-1' } }] },
    })
    const propVal = (prop as { value: { ok: boolean; id: string; consentHash: string } }).value
    expect(propVal.ok).toBe(true)
    expect(typeof propVal.consentHash).toBe('string')

    // Before owner UI approval -> refused
    const before = await dispatcher.dispatch(builderCtx(), { domain: 'blueprint', action: 'apply', params: { id: propVal.id } })
    expect(before.ok).toBe(false)

    // Approve via structured consent gate -> canonical apply succeeds
    const decided = consentGate!.decide({
      kind: 'blueprint',
      proposalId: propVal.id,
      contentHash: propVal.consentHash,
      decision: 'approve',
      actor: { kind: 'owner-ui', id: 'browser-owner' },
    })
    expect(decided.ok).toBe(true)
    const after = await dispatcher.dispatch(builderCtx(), { domain: 'blueprint', action: 'apply', params: { id: propVal.id } })
    expect((after as { value: { ok: boolean; state: string } }).value).toMatchObject({ ok: true, state: 'applied' })
  })

  it('filters L1/L2/L3 help strictly by role, supports all 21 ops drilldown, and executes zero side effects on help', async () => {
    const { fake, dispatcher } = setupBuilderEnv({ progressiveDisclosure: true })

    // Builder L1/L2/L3 help
    const l1 = await dispatcher.dispatch(builderCtx(), { action: 'help' })
    expect(l1.ok && l1.kind === 'help').toBe(true)
    const l1Domains = ((l1 as { value: { domains: Array<{ domain: string }> } }).value).domains.map(d => d.domain)
    expect(l1Domains).toEqual(['blueprint'])

    const l2 = await dispatcher.dispatch(builderCtx(), { domain: 'blueprint', action: 'help' })
    expect(l2.ok && l2.kind === 'help').toBe(true)
    const l2Actions = ((l2 as { value: { actions: Array<{ action: string }> } }).value).actions.map(a => a.action)
    expect(l2Actions.sort()).toEqual(['apply', 'propose', 'withdraw'])

    const l3 = await dispatcher.dispatch(builderCtx(), { domain: 'blueprint', action: 'help', params: { action: 'propose' } })
    expect(l3.ok && l3.kind === 'help').toBe(true)
    expect(BLUEPRINT_PROPOSE_OPS_HELP).toHaveLength(21)
    expect(BLUEPRINT_ACTION_HELP.propose.ops).toHaveLength(21)

    const opDetail = await dispatcher.dispatch(builderCtx(), {
      domain: 'blueprint',
      action: 'help',
      params: { action: 'propose', op: 'network.peer.add' },
    })
    expect(opDetail.ok && opDetail.kind === 'help').toBe(true)
    expect(JSON.stringify(opDetail.value)).toContain('network.peer.add')

    const unknownOp = await dispatcher.dispatch(builderCtx(), {
      domain: 'blueprint',
      action: 'help',
      params: { action: 'propose', op: 'network.nonexistent' },
    })
    expect(unknownOp.ok).toBe(false)

    // Non-builder roles MUST NOT see blueprint in help and MUST be denied on direct dispatch
    for (const role of ['member', 'observer', 'router', undefined] as const) {
      const ctx: DispatchCallerContext = {
        authenticated: true,
        executorSession: `session-${role ?? 'ordinary'}`,
        authoritySession: `session-${role ?? 'ordinary'}`,
        ...(role !== undefined ? { role } : {}),
        agent: { id: `session-${role ?? 'ordinary'}` },
      }
      const h1 = await dispatcher.dispatch(ctx, { action: 'help' })
      expect(h1.ok && h1.kind === 'help').toBe(true)
      expect(((h1 as { value: { domains: unknown[] } }).value).domains).toEqual([])

      const h2 = await dispatcher.dispatch(ctx, { domain: 'blueprint', action: 'help' })
      expect(h2.ok).toBe(false)

      const denied = await dispatcher.dispatch(ctx, {
        domain: 'blueprint',
        action: 'propose',
        params: { summary: 'Unauthorized', ops: [] },
      })
      expect(denied.ok).toBe(false)
      expect(!denied.ok && denied.kind === 'denied').toBe(true)
    }

    // Help calls MUST NEVER execute business side effects
    expect(fake.counts).toEqual({ submit: 0, agree: 0, withdraw: 0 })
  })

  it('meets ADR §4.3.2 payload budgets (>90% description drop, ≤58-char aliases) and keeps default off unchanged', () => {
    // Root tool budget
    expect(Array.from(A2A_ROOT_TOOL_DEFINITION.description).length).toBeLessThanOrEqual(A2A_BUDGETS.rootDescriptionChars)
    expect(Buffer.byteLength(JSON.stringify(A2A_ROOT_TOOL_DEFINITION), 'utf8')).toBeLessThanOrEqual(A2A_BUDGETS.rootDefinitionBytes)

    // Default (off) registration keeps verbatim full descriptions & zero enrolled actions
    const offEnv = setupBuilderEnv({ progressiveDisclosure: false })
    expect(offEnv.tools.get('superagent_blueprint_propose')!.description).toBe(BLUEPRINT_LEGACY_FULL_DESCRIPTIONS.propose)
    expect(offEnv.tools.get('superagent_blueprint_apply')!.description).toBe(BLUEPRINT_LEGACY_FULL_DESCRIPTIONS.apply)
    expect(offEnv.tools.get('superagent_blueprint_withdraw')!.description).toBe(BLUEPRINT_LEGACY_FULL_DESCRIPTIONS.withdraw)
    expect(offEnv.dispatcher.shouldExposeRoot(builderCtx())).toBe(false)

    // Opt-in progressive disclosure shrinks descriptions >90% without moving prose into parameter descriptions
    const onEnv = setupBuilderEnv({ progressiveDisclosure: true })
    expect(onEnv.dispatcher.shouldExposeRoot(builderCtx())).toBe(true)
    const names = ['superagent_blueprint_propose', 'superagent_blueprint_apply', 'superagent_blueprint_withdraw'] as const
    const expectedAliases = [
      legacyAliasDescription('blueprint', 'propose'),
      legacyAliasDescription('blueprint', 'apply'),
      legacyAliasDescription('blueprint', 'withdraw'),
    ]
    let beforeChars = 0
    let afterChars = 0
    let beforeParamBytes = 0
    let afterParamBytes = 0
    for (let i = 0; i < names.length; i++) {
      const offTool = offEnv.tools.get(names[i])!
      const onTool = onEnv.tools.get(names[i])!
      expect(onTool.description).toBe(expectedAliases[i])
      expect(Array.from(onTool.description).length).toBeLessThanOrEqual(A2A_BUDGETS.legacyAliasChars)
      beforeChars += Array.from(offTool.description).length
      afterChars += Array.from(onTool.description).length
      beforeParamBytes += Buffer.byteLength(JSON.stringify(offTool.parameters), 'utf8')
      afterParamBytes += Buffer.byteLength(JSON.stringify(onTool.parameters), 'utf8')
    }
    const reductionRatio = (beforeChars - afterChars) / beforeChars
    expect(reductionRatio).toBeGreaterThanOrEqual(0.9)
    expect(afterParamBytes).toBeLessThanOrEqual(beforeParamBytes)
  })

  it('persists ActionJournal records on success/refusal and denies assistant or unauthenticated callers', async () => {
    const journalDir = mkdtempSync(join(tmpdir(), 'sa-909-s1-journal-'))
    const { dispatcher, journal } = setupBuilderEnv({ progressiveDisclosure: true, journalDir })

    // Assistant role and unauthenticated callers are denied blueprint/*
    const asstDenied = await dispatcher.dispatch(builderCtx({ role: 'assistant', executorSession: 'session-asst', agent: { id: 'session-asst' } }), {
      domain: 'blueprint',
      action: 'propose',
      params: { summary: 'Denied', ops: [] },
    })
    expect(!asstDenied.ok && asstDenied.kind === 'denied').toBe(true)

    const unauthDenied = await dispatcher.dispatch(builderCtx({ authenticated: false }), {
      domain: 'blueprint',
      action: 'propose',
      params: { summary: 'Denied', ops: [] },
    })
    expect(!unauthDenied.ok && unauthDenied.kind === 'denied').toBe(true)

    // Allowed builder execution records canonical ActionIdentity + start/outcome journal entries
    const res = await dispatcher.dispatch(builderCtx({ callId: 'call-bp-1' }), {
      domain: 'blueprint',
      action: 'propose',
      params: { summary: 'Journaled', ops: [{ op: 'canvas.create', params: { canvas: 'c-1' } }] },
    })
    expect(res.ok && res.kind === 'action').toBe(true)
    expect(res.identity.capabilityId).toBe('superagent_blueprint_propose')
    expect(res.identity.domain).toBe('blueprint')
    expect(res.identity.action).toBe('propose')
    const id = (res as { value: { id: string } }).value.id

    // Refused D10 apply also persists settled ok:false + errorCode in ActionJournal
    const refusedApply = await dispatcher.dispatch(builderCtx({ callId: 'call-bp-2' }), {
      domain: 'blueprint',
      action: 'apply',
      params: { id },
    })
    expect(!refusedApply.ok && refusedApply.code === 'not-the-owner').toBe(true)

    const propRec = journal!.lookup(['session-builder'], { executionId: res.identity.executionId })
    expect(propRec).toMatchObject({
      status: 'found',
      started: { domain: 'blueprint', action: 'propose', capabilityId: 'superagent_blueprint_propose', phase: 'started' },
      final: { domain: 'blueprint', action: 'propose', capabilityId: 'superagent_blueprint_propose', phase: 'settled', ok: true },
    })
    const applyRec = journal!.lookup(['session-builder'], { executionId: refusedApply.identity.executionId })
    expect(applyRec).toMatchObject({
      status: 'found',
      started: { domain: 'blueprint', action: 'apply', capabilityId: 'superagent_blueprint_apply', phase: 'started' },
      final: { domain: 'blueprint', action: 'apply', capabilityId: 'superagent_blueprint_apply', phase: 'settled', ok: false, errorCode: 'not-the-owner' },
    })
  })
})
