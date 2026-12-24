// @vitest-environment node
/**
 * #909 Slice 3h (S3h) — non-superagent `s5-high-risk` actions (`network/route` / `a2a_route` and
 * `file/send` / `a2a_file_send`) on `A2aToolDispatcher` behind `superagentProgressiveDisclosure` (default OFF).
 *
 * Verifies:
 *  - `network/*` (8/8) and `file/*` (4/4) reach 100% manifest coverage in `PILOT_ALIASES`;
 *  - switch OFF preserves full `a2a_route` & `a2a_file_send` descriptions; switch ON cuts them by ≥80% to ≤58-char aliases;
 *  - real `createActTools().registerRoute()` equivalence: remote reply (`a2aPeerContent: true`), same-host `LOCAL_ROUTE`
 *    (`a2aPeerContent: false`), a refusal by this host (`code: -32000`), `AbortSignal`
 *    forwarding, and `timeoutMs` propagation onto the wired root `a2a` tool;
 *  - real `createFileTools().registerFileSend()` equivalence: same-host local hashing (#922, zero grants, `a2aPeerContent: false`),
 *    cross-host `grant_only: true` (`a2aPeerContent: false`), cross-host routed send (`a2aPeerContent: true`, `task_id` tagged,
 *    `AbortSignal` forwarded), local refusal grant rollback, and remote refusal live-grant preservation (`peerContent: true`);
 *  - strict ordinary-session-only policy: all 5 team roles (`router`/`member`/`observer`/`builder`/`assistant`) refused even
 *    with `granted` attempts, owner blocks respected on both legacy & canonical names, and `help` filtered accordingly.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import { BlobStore } from '../../src/blob-store.ts'
import { ExposureStore } from '../../src/exposure-store.ts'
import { JoinedSessions } from '../../src/joined-store.ts'
import { LOCAL_ROUTE } from '../../src/node-self.ts'
import { ActionJournal } from '../../src/superagent/host/action-identity.ts'
import {
  enrollHighRiskSendPilot,
  HIGH_RISK_SEND_ACTION_HELP,
  HIGH_RISK_SEND_PILOT_ACTIONS,
  highRiskSendCapabilityId,
} from '../../src/superagent/host/high-risk-send-dispatch.ts'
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
import { createActTools } from '../../src/tools/act.ts'
import { createFileTools } from '../../src/tools/files.ts'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-s3h-'))
  dirs.push(dir)
  return dir
}

const caller = (
  session: string,
  role?: Role,
  extra: Partial<DispatchCallerContext> = {},
): DispatchCallerContext => ({
  authenticated: true,
  executorSession: session,
  authoritySession: session,
  ...(role !== undefined ? { role } : {}),
  agent: { id: session },
  ...extra,
})

describe('#909 S3h network/route & file/send — manifest accounting, budgets, and switch discipline', () => {
  it('completes 8/8 network/* and 4/4 file/* manifest coverage in PILOT_ALIASES and stays within A2A_BUDGETS', () => {
    expect(HIGH_RISK_SEND_PILOT_ACTIONS).toEqual([
      ['network', 'route'],
      ['file', 'send'],
    ])
    for (const [domain, action] of HIGH_RISK_SEND_PILOT_ACTIONS) {
      const entry = resolveCanonicalAction(domain, action)
      expect(entry, `${domain}/${action}`).toBeDefined()
      expect(entry!.wave).toBe('s5-high-risk')
      expect(entry!.peerContent).toBe('remote-capable')
      expect(entry!.teamScoped).toBe(false)
      const capId = highRiskSendCapabilityId(domain, action)
      expect(capId).toBe(entry!.capabilityId)
      expect(PILOT_ALIASES.get(capId)).toBe(legacyAliasDescription(domain, action))
      expect(PILOT_ALIASES.get(capId)!.length).toBeLessThanOrEqual(A2A_BUDGETS.legacyAliasChars)
      const help = HIGH_RISK_SEND_ACTION_HELP[`${domain}/${action}` as keyof typeof HIGH_RISK_SEND_ACTION_HELP]
      expect(help.summary.length).toBeGreaterThan(10)
      expect(JSON.stringify(help).length).toBeLessThanOrEqual(A2A_BUDGETS.helpActionChars)
    }

    expect(() => highRiskSendCapabilityId('outbound', 'request')).toThrow(/not an S3h high-risk send action/)
    expect(() => highRiskSendCapabilityId('network', 'teams')).toThrow(/not an S3h high-risk send action/)

    const networkEntries = A2A_TOOL_MANIFEST.filter(e => e.domain === 'network')
    expect(networkEntries).toHaveLength(8)
    for (const item of networkEntries) {
      expect(PILOT_ALIASES.has(item.capabilityId), `network/${item.action}`).toBe(true)
    }

    const fileEntries = A2A_TOOL_MANIFEST.filter(e => e.domain === 'file')
    expect(fileEntries).toHaveLength(4)
    for (const item of fileEntries) {
      expect(PILOT_ALIASES.has(item.capabilityId), `file/${item.action}`).toBe(true)
    }
  })

  it('switch OFF keeps full descriptions unchanged; switch ON cuts a2a_route & a2a_file_send descriptions by ≥80%', async () => {
    const dir = makeTempDir()
    const makeCtx = async () => {
      const ctx = new Context()
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      return ctx
    }
    const offCtx = await makeCtx()
    const onCtx = await makeCtx()
    const progressive = createProgressiveDisclosure()

    const registerBoth = (ctx: Context, alias?: ReturnType<typeof createProgressiveDisclosure>['alias']) => {
      createActTools({
        ctx,
        config: { team: 'host-a', routeTimeoutMs: 42_000 } as never,
        logger: { info: () => {}, warn: () => {}, error: () => {} } as never,
        sessionNodes: new Map(),
        joinedSessions: new JoinedSessions(join(dir, 'joined.json')),
        exposureStore: new ExposureStore(join(dir, 'exposure.json')),
        reportRing: [],
        recordTeamAudit: () => {},
        a2aJoinGateRefusal: () => {},
        id8: id => id.slice(0, 8),
        routeTrunk: async () => ({ ok: true }),
        ...(alias !== undefined ? { alias } : {}),
      }).registerRoute()

      createFileTools({
        ctx,
        config: { apiKey: '', team: 'host-a', linkKeys: [] } as never,
        blobStore: new BlobStore(join(dir, 'blobs-desc')),
        canvasMembersOf: () => [],
        ownCardUrl: () => 'http://127.0.0.1:3080/.well-known/agent-card.json',
        sessionTeamOf: () => 'host-a/11111111',
        a2aJoinGateRefusal: () => {},
        routeTrunk: async () => ({ ok: true }),
        peerFetch: globalThis.fetch,
        originClaimHeaders: () => ({}),
        ...(alias !== undefined ? { alias } : {}),
      }).registerFileSend()
    }

    registerBoth(offCtx)
    registerBoth(onCtx, progressive.alias)

    let totalBefore = 0
    let totalAfter = 0
    for (const [domain, action] of HIGH_RISK_SEND_PILOT_ACTIONS) {
      const capId = highRiskSendCapabilityId(domain, action)
      const offDesc = (offCtx.tools.get(capId) as unknown as { description: string }).description
      const onDesc = (onCtx.tools.get(capId) as unknown as { description: string }).description
      expect(offDesc.startsWith('Legacy alias:'), capId).toBe(false)
      expect(onDesc, capId).toBe(legacyAliasDescription(domain, action))
      expect(onDesc.length, capId).toBeLessThanOrEqual(A2A_BUDGETS.legacyAliasChars)
      totalBefore += offDesc.length
      totalAfter += onDesc.length
    }
    expect(totalAfter).toBeLessThanOrEqual(totalBefore * 0.2)
  })
})

describe('#909 S3h network/route & file/send — real tool equivalence, taint, rollback, and security boundaries', () => {
  it('network/route matches legacy a2a_route for remote, local, a refusal by this host, AbortSignal, and root timeoutMs', async () => {
    const dir = makeTempDir()
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const trunkCalls: Array<{ args: unknown; agentId: unknown; signal?: AbortSignal }> = []
    let nextReply: Record<string, unknown> & { [LOCAL_ROUTE]?: true } = {
      ok: true,
      team: 'peer-b/a1b2c3d4',
      task_id: 'task-r1',
      task_status: 'completed',
      context_id: 'ctx-1',
      reply: 'remote hello',
    }

    const progressive = createProgressiveDisclosure()
    createActTools({
      ctx,
      config: { team: 'host-a', routeTimeoutMs: 123_456 } as never,
      logger: { info: () => {}, warn: () => {}, error: () => {} } as never,
      sessionNodes: new Map(),
      joinedSessions: new JoinedSessions(join(dir, 'joined.json')),
      exposureStore: new ExposureStore(join(dir, 'exposure.json')),
      reportRing: [],
      recordTeamAudit: () => {},
      a2aJoinGateRefusal: () => {},
      id8: id => id.slice(0, 8),
      routeTrunk: async (args, agent, signal) => {
        trunkCalls.push({ args, agentId: agent?.id, signal })
        return nextReply as never
      },
      alias: progressive.alias,
    }).registerRoute()

    const lookup = (id: string) => ctx.tools.get(id) as unknown as RegisteredLegacyTool | undefined
    const journalRows: Array<{ capabilityId: string; phase: string; peerContent?: boolean }> = []
    const journal = new ActionJournal({
      dir: '/virtual-journal',
      persistLine: (_file, line) => { journalRows.push(JSON.parse(line) as { capabilityId: string; phase: string; peerContent?: boolean }) },
    })
    const dispatcher = new A2aToolDispatcher({ journal })
    expect(enrollHighRiskSendPilot(dispatcher, lookup)).toEqual(['network/route'])

    // 1. Remote route: matches legacy, forwards signal, marks peerContent=true.
    const ac = new AbortController()
    const routeParams = { team: 'peer-b/a1b2c3d4', message: 'ping', async: false }
    const directRemote = await lookup('a2a_route')!.execute(routeParams, { agent: { id: 'session-plain' }, signal: ac.signal })
    const rootRemote = await dispatcher.dispatch(caller('session-plain', undefined, { signal: ac.signal }), {
      domain: 'network',
      action: 'route',
      params: routeParams,
    })
    expect(rootRemote.ok && rootRemote.kind === 'action').toBe(true)
    if (rootRemote.ok && rootRemote.kind === 'action') {
      expect(rootRemote.value).toEqual(directRemote)
      expect(rootRemote.identity.capabilityId).toBe('a2a_route')
      expect(rootRemote.presentationMeta.a2aPeerContent).toBe(true)
    }
    expect(trunkCalls[1]!.signal).toBe(ac.signal)

    // 2. Local same-host route ([LOCAL_ROUTE]: true -> peer_content: false): marks a2aPeerContent=false (B1-2).
    nextReply = {
      [LOCAL_ROUTE]: true,
      ok: true,
      team: 'host-a/22222222',
      task_id: 'task-l1',
      task_status: 'completed',
      context_id: 'ctx-2',
      reply: 'local reply',
    }
    const rootLocal = await dispatcher.dispatch(caller('session-plain', undefined), {
      domain: 'network',
      action: 'route',
      params: { team: 'host-a/22222222', message: 'local ping' },
    })
    expect(rootLocal.ok && rootLocal.kind === 'action').toBe(true)
    if (rootLocal.ok && rootLocal.kind === 'action') {
      expect(rootLocal.value).toMatchObject({ ok: true, peer_content: false, reply: 'local reply' })
      expect(rootLocal.presentationMeta.a2aPeerContent).toBe(false)
    }

    // 3. What this host refuses itself: refused identically, peerContent=false in journal.
    nextReply = { [LOCAL_ROUTE]: true, ok: false, code: -32000, error: "the host's own mailbox" }
    const processRefusal = await dispatcher.dispatch(caller('session-plain', undefined), {
      domain: 'network',
      action: 'route',
      params: { team: 'host-a', message: 'should refuse' },
    })
    expect(processRefusal).toMatchObject({ ok: false, kind: 'error', code: '-32000' })
    const settled = journalRows.filter(r => r.phase === 'settled')
    expect(settled.map(r => r.capabilityId)).toEqual(['a2a_route', 'a2a_route', 'a2a_route'])
    expect(settled.map(r => r.peerContent)).toEqual([true, false, false])

    // 4. Wired root `a2a` tool inherits `a2a_route`'s `timeoutMs`.
    const roles = new RoleTools({ progressive: progressive.roleHooks, roleOf: () => undefined, agentOf: () => undefined, logger: { warn: () => {} } })
    const done = progressive.finish(ctx, roles, () => {})
    expect(done.rootRegistered).toBe(true)
    expect((ctx.tools.get('a2a') as unknown as { timeoutMs?: number }).timeoutMs).toBe(123_456)
  })

  it('file/send matches legacy a2a_file_send across local #922, grant_only, remote route, local rollback, and remote live-grant preservation', async () => {
    const dir = makeTempDir()
    const ws = join(dir, 'ws')
    const blobDir = join(dir, 'blobs')
    const sampleFile = join(dir, 'sample.txt')
    writeFileSync(sampleFile, 'hello s3h file channel\n', 'utf8')

    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const blobStore = new BlobStore(blobDir)
    const trunkCalls: Array<{ args: unknown; signal?: AbortSignal }> = []
    let trunkOutcome: Record<string, unknown> & { [LOCAL_ROUTE]?: true } = { ok: true, task_id: 'task-fs-1', delivered: true }

    createFileTools({
      ctx,
      config: { apiKey: '', team: 'host-a', linkKeys: [] } as never,
      blobStore,
      canvasMembersOf: () => [],
      ownCardUrl: () => 'http://host-a.example:3080/.well-known/agent-card.json',
      sessionTeamOf: () => 'host-a/11111111',
      a2aJoinGateRefusal: () => {},
      routeTrunk: async (args, _agent, signal) => {
        trunkCalls.push({ args, signal })
        return trunkOutcome as never
      },
      peerFetch: globalThis.fetch,
      originClaimHeaders: () => ({}),
      isSameHostTarget: team => team === 'host-a/22222222',
    }).registerFileSend()

    const lookup = (id: string) => ctx.tools.get(id) as unknown as RegisteredLegacyTool | undefined
    const journalRows: Array<{ capabilityId: string; phase: string; peerContent?: boolean }> = []
    const journal = new ActionJournal({
      dir: '/virtual-journal',
      persistLine: (_file, line) => { journalRows.push(JSON.parse(line) as { capabilityId: string; phase: string; peerContent?: boolean }) },
    })
    const dispatcher = new A2aToolDispatcher({ journal })
    expect(enrollHighRiskSendPilot(dispatcher, lookup)).toEqual(['file/send'])

    const plainAgent = { id: 'session-plain', workspace: ws }
    const plainCtx = (signal?: AbortSignal) => caller('session-plain', undefined, { agent: plainAgent, ...(signal !== undefined ? { signal } : {}) })

    // 1. Same-host target (#922): local hash in place, zero grants, peerContent=false.
    const directLocal = await lookup('a2a_file_send')!.execute({ paths: [sampleFile], team: 'host-a/22222222' }, { agent: plainAgent })
    const rootLocal = await dispatcher.dispatch(plainCtx(), {
      domain: 'file',
      action: 'send',
      params: { paths: [sampleFile], team: 'host-a/22222222' },
    })
    expect(rootLocal.ok && rootLocal.kind === 'action').toBe(true)
    if (rootLocal.ok && rootLocal.kind === 'action') {
      expect(rootLocal.value).toEqual(directLocal)
      expect(rootLocal.value).toMatchObject({ ok: true, local: true, peer_content: false })
      expect(rootLocal.presentationMeta.a2aPeerContent).toBe(false)
    }
    expect(blobStore.grantsBy('session-plain')).toHaveLength(0)

    // 2. Cross-host grant_only: stages grant, does not call routeTrunk, peerContent=false.
    const rootGrantOnly = await dispatcher.dispatch(plainCtx(), {
      domain: 'file',
      action: 'send',
      params: { paths: [sampleFile], team: 'peer-b/canvas/ops', grant_only: true },
    })
    expect(rootGrantOnly.ok && rootGrantOnly.kind === 'action').toBe(true)
    if (rootGrantOnly.ok && rootGrantOnly.kind === 'action') {
      expect(rootGrantOnly.value).toMatchObject({ ok: true, grant_only: true, notified: false, peer_content: false })
      expect(rootGrantOnly.presentationMeta.a2aPeerContent).toBe(false)
    }
    expect(trunkCalls).toHaveLength(0)
    expect(blobStore.grantsBy('session-plain').filter(g => g.to === 'peer-b/canvas/ops')).toHaveLength(1)

    // 3. Cross-host routed send: stages grant, forwards signal, tags task_id, peerContent=true.
    const ac = new AbortController()
    const rootSent = await dispatcher.dispatch(plainCtx(ac.signal), {
      domain: 'file',
      action: 'send',
      params: { paths: [sampleFile], team: 'peer-c/canvas/ops', note: 'see report' },
    })
    expect(rootSent.ok && rootSent.kind === 'action').toBe(true)
    if (rootSent.ok && rootSent.kind === 'action') {
      expect(rootSent.value).toMatchObject({ ok: true, task_id: 'task-fs-1', peer_content: true })
      expect(rootSent.presentationMeta.a2aPeerContent).toBe(true)
    }
    expect(trunkCalls).toHaveLength(1)
    expect(trunkCalls[0]!.signal).toBe(ac.signal)
    expect(blobStore.grantsBy('session-plain').find(g => g.to === 'peer-c/canvas/ops')?.taskId).toBe('task-fs-1')

    // 4. Local routing refusal: rolls back fresh grant cleanly, journal records peerContent=false.
    trunkOutcome = { [LOCAL_ROUTE]: true, ok: false, error: 'target not joined locally' }
    const rolledBack = await dispatcher.dispatch(plainCtx(), {
      domain: 'file',
      action: 'send',
      params: { paths: [sampleFile], team: 'peer-d/canvas/ops' },
    })
    expect(rolledBack.ok).toBe(false)
    expect(blobStore.grantsBy('session-plain').filter(g => g.to === 'peer-d/canvas/ops')).toHaveLength(0)

    // 5. Remote refusal (no LOCAL_ROUTE): preserves live grant for revocation, journal records peerContent=true.
    trunkOutcome = { ok: false, error: 'peer rejected after ingress' }
    const remoteFail = await dispatcher.dispatch(plainCtx(), {
      domain: 'file',
      action: 'send',
      params: { paths: [sampleFile], team: 'peer-e/canvas/ops' },
    })
    expect(remoteFail.ok).toBe(false)
    expect(blobStore.grantsBy('session-plain').filter(g => g.to === 'peer-e/canvas/ops')).toHaveLength(1)

    const settled = journalRows.filter(r => r.phase === 'settled')
    expect(settled.every(r => r.capabilityId === 'a2a_file_send')).toBe(true)
    expect(settled.map(r => r.peerContent)).toEqual([false, false, true, false, true])
  })

  it('refuses all team roles (even with granted attempt) and respects owner blocks across RoleTools.guard, root dispatch, and help', async () => {
    const dir = makeTempDir()
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    let routeHits = 0
    let fileSendHits = 0
    const progressive = createProgressiveDisclosure()

    createActTools({
      ctx,
      config: { team: 'host-a', routeTimeoutMs: 60_000 } as never,
      logger: { info: () => {}, warn: () => {}, error: () => {} } as never,
      sessionNodes: new Map(),
      joinedSessions: new JoinedSessions(join(dir, 'joined.json')),
      exposureStore: new ExposureStore(join(dir, 'exposure.json')),
      reportRing: [],
      recordTeamAudit: () => {},
      a2aJoinGateRefusal: () => {},
      id8: id => id.slice(0, 8),
      routeTrunk: async () => { routeHits += 1; return { ok: true, reply: 'ok' } },
      alias: progressive.alias,
    }).registerRoute()

    createFileTools({
      ctx,
      config: { apiKey: '', team: 'host-a', linkKeys: [] } as never,
      blobStore: new BlobStore(join(dir, 'blobs-role')),
      canvasMembersOf: () => [],
      ownCardUrl: () => 'http://host-a.example:3080/.well-known/agent-card.json',
      sessionTeamOf: () => 'host-a/11111111',
      a2aJoinGateRefusal: () => {},
      routeTrunk: async () => { fileSendHits += 1; return { ok: true } },
      peerFetch: globalThis.fetch,
      originClaimHeaders: () => ({}),
      alias: progressive.alias,
    }).registerFileSend()

    const presetKey = {}
    createScope(ctx, presetKey)
    const roleMap: Record<string, Role | undefined> = {
      p1: undefined,
      r1: 'router',
      m1: 'member',
      o1: 'observer',
      b1: 'builder',
      a1: 'assistant',
    }
    const agents = new Map<string, RoleAgent & { ctx: Context }>()
    for (const id of Object.keys(roleMap)) {
      const agent = { id } as { id: string; ctx?: Context }
      const scope = createScope(ctx, agent, { parent: presetKey })
      agent.ctx = Object.create(scope.ctx, { tools: { value: scope.ctx.get('tools') } }) as Context
      agents.set(id, agent as unknown as RoleAgent & { ctx: Context })
    }

    const roles = new RoleTools({
      progressive: progressive.roleHooks,
      roleOf: id => roleMap[id],
      // Even if a team claims a2a_route/a2a_file_send in grantedOf, grantableTool MUST reject both.
      grantedOf: () => ['a2a_route', 'a2a_file_send'],
      agentOf: id => agents.get(id),
      logger: { warn: () => {} },
    })
    const done = progressive.finish(ctx, roles, () => {})
    expect(done.enrolled.sort()).toEqual(['a2a_file_send', 'a2a_route'])
    expect(done.rootRegistered).toBe(true)
    for (const agent of agents.values()) roles.sync(agent)

    const rootTool = ctx.tools.get('a2a') as unknown as {
      execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>>
    }

    // Ordinary session sees both actions in help and passes guard.
    expect(roles.guard('a2a', agents.get('p1'), { domain: 'network', action: 'route', params: { team: 'x/1', message: 'hi' } })).toBeUndefined()
    expect(roles.guard('a2a', agents.get('p1'), { domain: 'file', action: 'send', params: { paths: ['a'], team: 'x/1' } })).toBeUndefined()
    const plainHelp = await rootTool.execute({ action: 'help' }, { agent: agents.get('p1') })
    expect(plainHelp.ok).toBe(true)
    expect(JSON.stringify(plainHelp)).toContain('network')
    expect(JSON.stringify(plainHelp)).toContain('file')

    // Every team role is refused by guard AND root dispatch, hidden in help, with zero business calls.
    for (const id of ['r1', 'm1', 'o1', 'b1', 'a1']) {
      const agent = agents.get(id)!
      const routeCall = { domain: 'network', action: 'route', params: { team: 'peer/1', message: 'hi' } }
      const fileCall = { domain: 'file', action: 'send', params: { paths: ['a.txt'], team: 'peer/1' } }
      expect(roles.guard('a2a', agent, routeCall), `${id} route guard`).toBe(roles.guard('a2a_route', agent, routeCall.params))
      expect(roles.guard('a2a', agent, routeCall), `${id} route refused`).toBeDefined()
      expect(roles.guard('a2a', agent, fileCall), `${id} file guard`).toBe(roles.guard('a2a_file_send', agent, fileCall.params))
      expect(roles.guard('a2a', agent, fileCall), `${id} file refused`).toBeDefined()

      expect(await rootTool.execute(routeCall, { agent }), `${id} route exec`).toMatchObject({ ok: false, code: 'unauthorized' })
      expect(await rootTool.execute(fileCall, { agent }), `${id} file exec`).toMatchObject({ ok: false, code: 'unauthorized' })
    }

    // Unauthenticated call is refused.
    expect(await rootTool.execute({ domain: 'network', action: 'route', params: { team: 'peer/1', message: 'hi' } }, {})).toMatchObject({ ok: false, code: 'unauthenticated' })
    expect(routeHits).toBe(0)
    expect(fileSendHits).toBe(0)

    // Owner blocks on ordinary session (both canonical `network/route` and legacy `a2a_file_send`) refuse dispatch and hide from help.
    const blockedRoute = await progressive.dispatcher.dispatch(
      caller('p1', undefined, { blocked: ['network/route', 'a2a_file_send'] }),
      { domain: 'network', action: 'route', params: { team: 'peer/1', message: 'hi' } },
    )
    expect(blockedRoute).toMatchObject({ ok: false, code: 'unauthorized' })
    const blockedFile = await progressive.dispatcher.dispatch(
      caller('p1', undefined, { blocked: ['network/route', 'a2a_file_send'] }),
      { domain: 'file', action: 'send', params: { paths: ['a.txt'], team: 'peer/1' } },
    )
    expect(blockedFile).toMatchObject({ ok: false, code: 'unauthorized' })
    expect(progressive.dispatcher.visibleActionCount(caller('p1', undefined, { blocked: ['network/route', 'a2a_file_send'] }))).toBe(0)
    expect(routeHits).toBe(0)
    expect(fileSendHits).toBe(0)
  })

  it('wired root `a2a` preserves exact structured failure payloads (grants/revoke/next on file/send, acceptance/task_id/code on network/route) and peer_content taint', async () => {
    const dir = makeTempDir()
    const sampleFile = join(dir, 'artifact.bin')
    writeFileSync(sampleFile, 'structured failure payload check\n', 'utf8')

    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const blobStore = new BlobStore(join(dir, 'blobs-root-fail'))
    const progressive = createProgressiveDisclosure()

    let nextRouteFail: Record<string, unknown> & { [LOCAL_ROUTE]?: true } = {
      ok: false,
      acceptance: 'unknown',
      task_id: 'task-uncertain-42',
      error: 'connection reset after send',
    }
    let nextFileTrunkFail: Record<string, unknown> & { [LOCAL_ROUTE]?: true } = {
      ok: false,
      acceptance: 'unknown',
      task_id: 'task-file-uncertain-9',
      error: 'peer timed out after ingress',
    }

    createActTools({
      ctx,
      config: { team: 'host-a', routeTimeoutMs: 60_000 } as never,
      logger: { info: () => {}, warn: () => {}, error: () => {} } as never,
      sessionNodes: new Map(),
      joinedSessions: new JoinedSessions(join(dir, 'joined-fail.json')),
      exposureStore: new ExposureStore(join(dir, 'exposure-fail.json')),
      reportRing: [],
      recordTeamAudit: () => {},
      a2aJoinGateRefusal: () => {},
      id8: id => id.slice(0, 8),
      routeTrunk: async () => nextRouteFail as never,
      alias: progressive.alias,
    }).registerRoute()

    createFileTools({
      ctx,
      config: { apiKey: '', team: 'host-a', linkKeys: [] } as never,
      blobStore,
      canvasMembersOf: () => [],
      ownCardUrl: () => 'http://host-a.example:3080/.well-known/agent-card.json',
      sessionTeamOf: () => 'host-a/11111111',
      a2aJoinGateRefusal: () => {},
      routeTrunk: async () => nextFileTrunkFail as never,
      peerFetch: globalThis.fetch,
      originClaimHeaders: () => ({}),
      alias: progressive.alias,
    }).registerFileSend()

    const roles = new RoleTools({
      progressive: progressive.roleHooks,
      roleOf: () => undefined,
      agentOf: () => undefined,
      logger: { warn: () => {} },
    })
    expect(progressive.finish(ctx, roles, () => {}).rootRegistered).toBe(true)

    const legacyRoute = ctx.tools.get('a2a_route') as unknown as RegisteredLegacyTool
    const legacyFileSend = ctx.tools.get('a2a_file_send') as unknown as RegisteredLegacyTool
    const rootTool = ctx.tools.get('a2a') as unknown as {
      execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>>
      output: { presentationMeta: (args: unknown, value: unknown) => Record<string, unknown> }
    }
    const plainExec = { agent: { id: 'session-plain', workspace: dir } }

    // 1. file/send failure with live grants (unknown delivery status): root preserves grants, revoke, acceptance, task_id, next, peer_content verbatim.
    const liveArgs = { paths: [sampleFile], team: 'peer-live/canvas/ops' }
    const directLive = await legacyFileSend.execute(liveArgs, plainExec) as Record<string, unknown>
    const rootLiveCall = { domain: 'file', action: 'send', params: liveArgs }
    const rootLive = await rootTool.execute(rootLiveCall, plainExec)
    const stripExpiry = (r: Record<string, unknown>) => ({
      ...r,
      files: Array.isArray(r.files) ? (r.files as Array<Record<string, unknown>>).map(({ expiresAt: _e, ...rest }) => rest) : r.files,
    })
    expect(stripExpiry(rootLive)).toEqual(stripExpiry(directLive))
    expect(rootLive).toMatchObject({
      ok: false,
      grants: 'live',
      acceptance: 'unknown',
      task_id: 'task-file-uncertain-9',
      peer_content: true,
    })
    expect(Array.isArray(rootLive.revoke) && (rootLive.revoke as unknown[]).length === 1).toBe(true)
    expect(typeof rootLive.next === 'string' && rootLive.next.includes('a2a_file_revoke')).toBe(true)
    expect(rootTool.output.presentationMeta(rootLiveCall, rootLive)).toEqual({ a2aPeerContent: true, a2aOutboundBody: false })

    // 2. file/send local refusal with rolled-back grants: root preserves grants='rolled-back', rolled_back, next, peer_content=false verbatim.
    nextFileTrunkFail = { [LOCAL_ROUTE]: true, ok: false, error: 'local target missing' }
    const rbArgs = { paths: [sampleFile], team: 'peer-rb/canvas/ops' }
    const directRb = await legacyFileSend.execute(rbArgs, plainExec) as Record<string, unknown>
    const rootRbCall = { domain: 'file', action: 'send', params: rbArgs }
    const rootRb = await rootTool.execute(rootRbCall, plainExec)
    expect(stripExpiry(rootRb)).toEqual(stripExpiry(directRb))
    expect(rootRb).toMatchObject({
      ok: false,
      grants: 'rolled-back',
      rolled_back: 1,
      kept_pre_existing: 0,
      kept_concurrent: 0,
      peer_content: false,
    })
    expect(typeof rootRb.next === 'string').toBe(true)
    expect(rootTool.output.presentationMeta(rootRbCall, rootRb)).toEqual({ a2aPeerContent: false, a2aOutboundBody: false })

    // 3. network/route failure with unknown delivery status: root preserves acceptance, task_id, error, peer_content=true verbatim.
    const unknownRouteArgs = { team: 'peer-z/11111111', message: 'check' }
    const directUnknownRoute = await legacyRoute.execute(unknownRouteArgs, plainExec)
    const rootUnknownCall = { domain: 'network', action: 'route', params: unknownRouteArgs }
    const rootUnknownRoute = await rootTool.execute(rootUnknownCall, plainExec)
    expect(rootUnknownRoute).toEqual(directUnknownRoute)
    expect(rootUnknownRoute).toMatchObject({
      ok: false,
      acceptance: 'unknown',
      task_id: 'task-uncertain-42',
      error: 'connection reset after send',
      peer_content: true,
    })
    expect(rootTool.output.presentationMeta(rootUnknownCall, rootUnknownRoute)).toEqual({ a2aPeerContent: true, a2aOutboundBody: false })

    // 4. network/route refused by this host: root preserves numeric code -32000, error, peer_content=false verbatim.
    nextRouteFail = { [LOCAL_ROUTE]: true, ok: false, code: -32000, error: "the host's own mailbox" }
    const procArgs = { team: 'host-a', message: 'bad target' }
    const directProc = await legacyRoute.execute(procArgs, plainExec)
    const rootProcCall = { domain: 'network', action: 'route', params: procArgs }
    const rootProc = await rootTool.execute(rootProcCall, plainExec)
    expect(rootProc).toEqual(directProc)
    expect(rootProc).toMatchObject({ ok: false, code: -32000, peer_content: false })
    expect(rootTool.output.presentationMeta(rootProcCall, rootProc)).toEqual({ a2aPeerContent: false, a2aOutboundBody: false })
  })
})
