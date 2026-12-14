// @vitest-environment node
/**
 * #909 Slice 3f (S3f) — Remaining `s3-core` write/side-effect actions (`network/task-read`, `network/exposure`,
 * `network/report`, `builder/issue-propose`, `builder/issue-file`) plus S3c `file/*` wiring and `AbortSignal`
 * forwarding on the progressive-disclosure dispatcher (opt-in behind `superagentProgressiveDisclosure`, default OFF).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { ExposureStore } from '../../src/exposure-store.ts'
import { JoinedSessions } from '../../src/joined-store.ts'
import { registerBuilderIssueTools } from '../../src/superagent/host/builder-tools.ts'
import { StructuredConsentGate } from '../../src/superagent/host/consent-gate.ts'
import {
  CORE_WRITE_ACTION_HELP,
  CORE_WRITE_PILOT_ACTIONS,
  coreWriteCapabilityId,
  enrollCoreWritePilot,
} from '../../src/superagent/host/core-write-dispatch.ts'
import { enrollFilePilot, FILE_PILOT_ACTIONS } from '../../src/superagent/host/file-dispatch.ts'
import { createProgressiveDisclosure, PILOT_ALIASES } from '../../src/superagent/host/progressive-wiring.ts'
import { RoleTools, type Role } from '../../src/superagent/host/role-tools.ts'
import type { RegisteredLegacyTool } from '../../src/superagent/host/ticket-dispatch.ts'
import { A2aToolDispatcher, type DispatchCallerContext } from '../../src/superagent/host/tool-dispatch.ts'
import { A2A_BUDGETS, A2A_TOOL_MANIFEST, legacyAliasDescription } from '../../src/superagent/host/tool-manifest.ts'
import { TaskBodies } from '../../src/task-bodies.ts'
import { createActTools } from '../../src/tools/act.ts'
import { registerTaskRead } from '../../src/tools/task-read.ts'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const caller = (session: string, role?: Role, signal?: AbortSignal): DispatchCallerContext => ({
  authenticated: true,
  executorSession: session,
  authoritySession: session,
  ...(role !== undefined ? { role } : {}),
  agent: { id: session },
  ...(signal !== undefined ? { signal } : {}),
})

describe('#909 S3f — manifest coverage, help budgets, and s3-core completion', () => {
  it('covers all remaining s3-core actions and completes 16/16 s3-core wave coverage in PILOT_ALIASES', () => {
    const s3CoreManifest = A2A_TOOL_MANIFEST.filter(e => e.wave === 's3-core')
    expect(s3CoreManifest).toHaveLength(16)
    for (const entry of s3CoreManifest) {
      expect(PILOT_ALIASES.has(entry.capabilityId), entry.capabilityId).toBe(true)
      expect(PILOT_ALIASES.get(entry.capabilityId)).toBe(legacyAliasDescription(entry.domain, entry.action))
      expect(PILOT_ALIASES.get(entry.capabilityId)!.length, entry.capabilityId).toBeLessThanOrEqual(A2A_BUDGETS.legacyAliasChars)
    }

    for (const [domain, action] of CORE_WRITE_PILOT_ACTIONS) {
      const capId = coreWriteCapabilityId(domain, action)
      const key = `${domain}/${action}` as keyof typeof CORE_WRITE_ACTION_HELP
      expect(CORE_WRITE_ACTION_HELP[key].summary.length).toBeGreaterThan(10)
      expect(PILOT_ALIASES.get(capId)).toBe(legacyAliasDescription(domain, action))
    }
    expect(() => coreWriteCapabilityId('network', 'route')).toThrow(/not an S3f/)
  })

  it('keeps L2 domain help and L3 action help within A2A_BUDGETS and enforces strict role filtering', async () => {
    const dispatcher = new A2aToolDispatcher()
    const fakeTool = (name: string): RegisteredLegacyTool => ({
      execute: async (args, exec) => ({ ok: true, tool: name, args, hasSignal: exec !== undefined && 'signal' in exec }),
    })
    const enrolled = enrollCoreWritePilot(dispatcher, id => fakeTool(id))
    expect(enrolled).toEqual(['network/task-read', 'network/exposure', 'network/report', 'builder/issue-propose', 'builder/issue-file'])

    // Builder sees ONLY builder/issue-* (never network/*); member sees ONLY network/task-read (MEMBER_DENY blocks exposure & report);
    // ordinary (non-team) session sees all 3 network/* actions (never builder/issue-*); router and assistant see NONE of these five.
    const builderRoot = await dispatcher.dispatch(caller('s-builder', 'builder'), { action: 'help' })
    expect(builderRoot.ok && builderRoot.kind === 'help').toBe(true)
    if (builderRoot.ok && builderRoot.kind === 'help') {
      expect(JSON.stringify(builderRoot.value).length).toBeLessThanOrEqual(A2A_BUDGETS.helpRootChars)
      expect(builderRoot.value.domains).toEqual([expect.objectContaining({ domain: 'builder', actions: 2 })])
    }
    const builderDomain = await dispatcher.dispatch(caller('s-builder', 'builder'), { domain: 'builder', action: 'help' })
    expect(builderDomain.ok && builderDomain.kind === 'help').toBe(true)
    if (builderDomain.ok && builderDomain.kind === 'help') {
      expect(JSON.stringify(builderDomain.value).length).toBeLessThanOrEqual(A2A_BUDGETS.helpDomainChars)
    }

    const memberRoot = await dispatcher.dispatch(caller('s-member', 'member'), { action: 'help' })
    expect(memberRoot.ok && memberRoot.kind === 'help').toBe(true)
    if (memberRoot.ok && memberRoot.kind === 'help') {
      expect(memberRoot.value.domains).toEqual([expect.objectContaining({ domain: 'network', actions: 1 })])
    }
    const ordinaryRoot = await dispatcher.dispatch(caller('s-plain', undefined), { action: 'help' })
    expect(ordinaryRoot.ok && ordinaryRoot.kind === 'help').toBe(true)
    if (ordinaryRoot.ok && ordinaryRoot.kind === 'help') {
      expect(ordinaryRoot.value.domains).toEqual([expect.objectContaining({ domain: 'network', actions: 3 })])
    }
    const netDomain = await dispatcher.dispatch(caller('s-plain', undefined), { domain: 'network', action: 'help' })
    expect(netDomain.ok && netDomain.kind === 'help').toBe(true)
    if (netDomain.ok && netDomain.kind === 'help') {
      expect(JSON.stringify(netDomain.value).length).toBeLessThanOrEqual(A2A_BUDGETS.helpDomainChars)
    }

    for (const [domain, action] of CORE_WRITE_PILOT_ACTIONS) {
      const roleForHelp = domain === 'builder' ? 'builder' : undefined
      const h = await dispatcher.dispatch(caller(`s-${String(roleForHelp ?? 'plain')}`, roleForHelp), { domain, action: 'help', params: { action } })
      expect(h.ok && h.kind === 'help', `${domain}/${action}`).toBe(true)
      if (h.ok && h.kind === 'help') {
        expect(JSON.stringify(h.value).length, `${domain}/${action}`).toBeLessThanOrEqual(A2A_BUDGETS.helpActionChars)
      }
    }

    // Role refusals: non-builder refused on builder/issue-*; builder/router/assistant/member/observer refused on MEMBER_DENY network/exposure & network/report.
    for (const badRole of ['router', 'member', 'observer', 'assistant', undefined] as const) {
      const denied = await dispatcher.dispatch(caller('s-other', badRole), { domain: 'builder', action: 'issue-propose', params: { repo: 'a/b', title: 't', body: 'b' } })
      expect(denied.ok, `issue-propose for ${String(badRole)}`).toBe(false)
    }
    for (const badRole of ['router', 'builder', 'assistant', 'member', 'observer'] as const) {
      const denied = await dispatcher.dispatch(caller('s-other', badRole), { domain: 'network', action: 'exposure', params: { tier: 'fleet' } })
      expect(denied.ok, `exposure for ${badRole}`).toBe(false)
    }
  })
})

describe('#909 S3f — real tool delegation, peerContent marking, and AbortSignal forwarding', () => {
  it('delegates network/task-read, network/exposure, and network/report identically to legacy tools with exact peerContent marks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 's3f-net-'))
    dirs.push(dir)
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const progressive = createProgressiveDisclosure()
    const joined = new JoinedSessions(join(dir, 'joined.json'))
    const exposure = new ExposureStore(join(dir, 'exposure.json'))
    const taskBodies = new TaskBodies(join(dir, 'task-bodies.json'))
    const reportRing: Array<{ at: number; level: 'info' | 'warning' | 'error'; message: string; session: string; task?: string }> = []
    const consumed: string[] = []

    const sessionId = 'session-member-s3f-1'
    joined.add(sessionId)
    taskBodies.keep('direct-s3f-001', sessionId, 'peer/alpha', 'hello from remote peer')

    const actTools = createActTools({
      ctx,
      config: {} as never,
      logger: { info: () => {}, warn: () => {} } as never,
      sessionNodes: new Map(),
      joinedSessions: joined,
      exposureStore: exposure,
      reportRing,
      recordTeamAudit: () => {},
      a2aJoinGateRefusal: () => {},
      id8: id => id.slice(0, 8),
      routeTrunk: async () => ({ ok: true }),
      alias: progressive.alias,
    })
    actTools.registerExposure()
    actTools.registerReport()
    registerTaskRead({ ctx, taskBodies, markConsumed: id => consumed.push(id), alias: progressive.alias })

    // Legacy tools carry short aliases when progressive disclosure is on.
    expect((ctx.tools.get('a2a_task_read') as unknown as { description: string }).description).toBe(legacyAliasDescription('network', 'task-read'))
    expect((ctx.tools.get('a2a_exposure') as unknown as { description: string }).description).toBe(legacyAliasDescription('network', 'exposure'))
    expect((ctx.tools.get('a2a_report') as unknown as { description: string }).description).toBe(legacyAliasDescription('network', 'report'))

    const roles = new RoleTools({ progressive: progressive.roleHooks, roleOf: () => 'member', agentOf: () => undefined, logger: { warn: () => {} } })
    const done = progressive.finish(ctx, roles, () => {})
    expect(done.enrolled).toEqual(['a2a_exposure', 'a2a_report', 'a2a_task_read'])

    // 1. network/task-read -> remote-capable -> a2aPeerContent: true, marks consumed, refuses other session.
    const readOk = await progressive.dispatcher.dispatch(caller(sessionId, 'member'), { domain: 'network', action: 'task-read', params: { task_id: 'direct-s3f-001' } })
    expect(readOk.ok && readOk.kind === 'action').toBe(true)
    if (readOk.ok && readOk.kind === 'action') {
      expect(readOk.value).toMatchObject({ ok: true, task_id: 'direct-s3f-001', from: 'peer/alpha', text: 'hello from remote peer' })
      expect(readOk.presentationMeta.a2aPeerContent).toBe(true)
    }
    expect(consumed).toEqual(['direct-s3f-001'])

    const readOther = await progressive.dispatcher.dispatch(caller('session-other-s3f', 'member'), { domain: 'network', action: 'task-read', params: { task_id: 'direct-s3f-001' } })
    expect(readOther.ok).toBe(false)

    // 2. network/exposure -> local -> a2aPeerContent: false, updates store (ordinary session; member is refused by MEMBER_DENY).
    const expDeniedMember = await progressive.dispatcher.dispatch(caller(sessionId, 'member'), { domain: 'network', action: 'exposure', params: { tier: 'fleet' } })
    expect(expDeniedMember.ok).toBe(false)
    const expOk = await progressive.dispatcher.dispatch(caller(sessionId, undefined), { domain: 'network', action: 'exposure', params: { tier: 'fleet' } })
    expect(expOk.ok && expOk.kind === 'action').toBe(true)
    if (expOk.ok && expOk.kind === 'action') {
      expect(expOk.value).toEqual({ ok: true, id: sessionId, tier: 'fleet' })
      expect(expOk.presentationMeta.a2aPeerContent).toBe(false)
    }
    expect(exposure.tierOf(sessionId)).toBe('fleet')

    // 3. network/report -> local -> a2aPeerContent: false, appends to reportRing (even unjoined ordinary session).
    const repOk = await progressive.dispatcher.dispatch(caller('session-unjoined-s3f', undefined), { domain: 'network', action: 'report', params: { message: 'off mesh notice', level: 'warning', task: 'tk-9' } })
    expect(repOk.ok && repOk.kind === 'action').toBe(true)
    if (repOk.ok && repOk.kind === 'action') {
      expect(repOk.value).toMatchObject({ ok: true, reportId: expect.stringMatching(/^report-/) })
      expect(repOk.presentationMeta.a2aPeerContent).toBe(false)
    }
    expect(reportRing).toHaveLength(1)
    expect(reportRing[0]).toMatchObject({ level: 'warning', message: 'off mesh notice', session: 'session-unjoined-s3f', task: 'tk-9' })

    await ctx.fiber.dispose()
  })

  it('delegates builder/issue-propose and builder/issue-file with AbortSignal cancellation forwarding intact', async () => {
    const dir = mkdtempSync(join(tmpdir(), 's3f-issue-'))
    dirs.push(dir)
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const progressive = createProgressiveDisclosure()
    const consentGate = new StructuredConsentGate(() => new Date(), join(dir, 'consents.json'))
    const builderId = 'session-builder-s3f'
    let ghCalls = 0
    let ghMode: 'ok' | 'hang' = 'ok'

    registerBuilderIssueTools(ctx, id => id === builderId, {
      gh: async () => {
        ghCalls += 1
        if (ghMode === 'hang') return await new Promise<string>(() => {})
        return JSON.stringify({ html_url: 'https://github.com/org/repo/issues/42', number: 42 })
      },
      repos: () => ['org/repo'],
      personMessage: () => undefined,
      structuredConsent: true,
      consentGate,
    }, progressive.alias)

    expect((ctx.tools.get('superagent_issue_propose') as unknown as { description: string }).description).toBe(legacyAliasDescription('builder', 'issue-propose'))
    expect((ctx.tools.get('superagent_issue_file') as unknown as { description: string }).description).toBe(legacyAliasDescription('builder', 'issue-file'))

    const roles = new RoleTools({ progressive: progressive.roleHooks, roleOf: id => (id === builderId ? 'builder' : 'member'), agentOf: () => undefined, logger: { warn: () => {} } })
    const done = progressive.finish(ctx, roles, () => {})
    expect(done.enrolled).toEqual(['superagent_issue_file', 'superagent_issue_propose'])

    const approveIssue = (proposalId: string, contentHash: string) => {
      expect(consentGate.decide({ kind: 'issue', proposalId, contentHash, decision: 'approve', actor: { kind: 'owner-ui', by: 'owner' } }).ok).toBe(true)
    }

    // 1. Propose + approve + file through `a2a` root tool -> succeeds and marks a2aPeerContent: false.
    const prop1 = await progressive.dispatcher.dispatch(caller(builderId, 'builder'), {
      domain: 'builder', action: 'issue-propose', params: { repo: 'org/repo', title: 'S3f bug', body: 'Repro details' },
    })
    expect(prop1.ok && prop1.kind === 'action').toBe(true)
    const draft1 = (prop1 as { value: { id: string; consentHash: string } }).value
    approveIssue(draft1.id, draft1.consentHash)

    const filed1 = await progressive.dispatcher.dispatch(caller(builderId, 'builder'), {
      domain: 'builder', action: 'issue-file', params: { id: draft1.id },
    })
    expect(filed1.ok && filed1.kind === 'action').toBe(true)
    if (filed1.ok && filed1.kind === 'action') {
      expect(filed1.value).toMatchObject({ ok: true, id: draft1.id, filed: { url: 'https://github.com/org/repo/issues/42', number: 42 } })
      expect(filed1.presentationMeta.a2aPeerContent).toBe(false)
    }
    expect(ghCalls).toBe(1)

    // 2. Pre-aborted AbortSignal forwarded through dispatcher cancels BEFORE gh runs!
    const prop2 = await progressive.dispatcher.dispatch(caller(builderId, 'builder'), {
      domain: 'builder', action: 'issue-propose', params: { repo: 'org/repo', title: 'Pre-abort', body: 'Should cancel before gh' },
    })
    const draft2 = (prop2 as { value: { id: string; consentHash: string } }).value
    approveIssue(draft2.id, draft2.consentHash)
    const preAborted = new AbortController()
    preAborted.abort()
    const cancel2 = await progressive.dispatcher.dispatch(caller(builderId, 'builder', preAborted.signal), {
      domain: 'builder', action: 'issue-file', params: { id: draft2.id },
    })
    expect(cancel2.ok).toBe(false)
    if (!cancel2.ok) expect(cancel2.code).toBe('cancelled')
    expect(ghCalls).toBe(1) // gh was NEVER invoked!
    expect(consentGate.get('issue', draft2.id)?.status).toBe('cancelled')

    // 3. Mid-flight AbortSignal forwarded through `a2a` root tool aborts hanging gh call cleanly!
    ghMode = 'hang'
    const prop3 = await progressive.dispatcher.dispatch(caller(builderId, 'builder'), {
      domain: 'builder', action: 'issue-propose', params: { repo: 'org/repo', title: 'Mid-abort', body: 'Should abort in flight' },
    })
    const draft3 = (prop3 as { value: { id: string; consentHash: string } }).value
    approveIssue(draft3.id, draft3.consentHash)
    const midAbort = new AbortController()
    const rootTool = ctx.tools.get('a2a') as unknown as { execute: (args: unknown, exec: { agent?: { id: unknown }; signal?: AbortSignal }) => Promise<Record<string, unknown>> }
    const pending = rootTool.execute(
      { domain: 'builder', action: 'issue-file', params: { id: draft3.id } },
      { agent: { id: builderId }, signal: midAbort.signal },
    )
    setTimeout(() => midAbort.abort(), 15)
    const cancel3 = await pending
    expect(cancel3).toMatchObject({ ok: false, code: 'cancelled' })
    expect(consentGate.get('issue', draft3.id)?.status).toBe('cancelled')

    await ctx.fiber.dispose()
  })

  it('forwards AbortSignal through file-dispatch (S3c wiring) and defaults to a valid signal when omitted', async () => {
    const dispatcher = new A2aToolDispatcher()
    const seenSignals: Array<AbortSignal | undefined> = []
    enrollFilePilot(dispatcher, id => ({
      execute: async (_args, exec) => {
        seenSignals.push((exec as { signal?: AbortSignal } | undefined)?.signal)
        return { ok: true, id }
      },
    }))
    expect(FILE_PILOT_ACTIONS).toHaveLength(3)

    // Omitted signal -> receives a real non-aborted AbortSignal (safe for AbortSignal.any in src/tools/files.ts).
    const r1 = await dispatcher.dispatch(caller('s-member', 'member'), { domain: 'file', action: 'fetch', params: { ref: 'x' } })
    expect(r1.ok && r1.kind === 'action').toBe(true)
    if (r1.ok && r1.kind === 'action') expect(r1.presentationMeta.a2aPeerContent).toBe(true)
    expect(seenSignals[0]).toBeInstanceOf(AbortSignal)
    expect(seenSignals[0]!.aborted).toBe(false)

    // Explicit signal -> exact AbortSignal instance forwarded untouched.
    const ac = new AbortController()
    const r2 = await dispatcher.dispatch(caller('s-member', 'member', ac.signal), { domain: 'file', action: 'grants', params: {} })
    expect(r2.ok && r2.kind === 'action').toBe(true)
    if (r2.ok && r2.kind === 'action') expect(r2.presentationMeta.a2aPeerContent).toBe(false)
    expect(seenSignals[1]).toBe(ac.signal)
  })
})
