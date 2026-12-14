// @vitest-environment node
/**
 * #909 S4b (B2 production wiring):
 * - Root bundle names (`a2a`, `run_code`) are never grantable, never blockable, and refused by `a2a_tool_request`
 *   BEFORE any `already-yours` branch, as well as on stale pending `tool` card replay (B2-2, B2-4).
 * - `SuperagentHost.auditCall` resolves canonical `ActionIdentity` for root `a2a` calls, evaluates `credentialVerdict`
 *   against the canonical capability + inner `params`, and persists immutable host-owned `credentialBinding` on the
 *   P1 credential card (never inside `DecisionSpec`) so restart recovery + `CREDENTIAL_BLOCK` targets only the exact
 *   canonical capability without trusting display text or blocking root `a2a` (B2-1, B2-2, B2-3, B2-5).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { CREDENTIAL_BLOCK, CREDENTIAL_STOP, SuperagentHost } from '../../src/superagent/host/index.ts'
import { createProgressiveDisclosure } from '../../src/superagent/host/progressive-wiring.ts'
import { blockableTool, grantableTool, RoleTools, type Role } from '../../src/superagent/host/role-tools.ts'
import { registerSuperagentTools, routeItem } from '../../src/superagent/host/tools.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
function makeTempHome(): string {
  const base = join(REPO_ROOT, 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, 'gh909-s4b-b2-'))
}

function bootHost(home: string, clock: { now: number }, teamId = 'team-primary') {
  const h = new SuperagentHost({
    decisionTeamId: teamId,
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-a', 'session-b'], remote: [] } : undefined,
    home,
    logger: { info: () => {}, warn: () => {} },
    deliverToSession: () => true,
    interval: () => () => {},
    memberTurn: () => ({ quiet: true, text: '' }),
    sessionName: (id: string) => id,
    presetOf: (id: string) => (id === 'session-b' ? 'superagent-observer' : undefined),
    now: () => new Date(clock.now).toISOString(),
  } as never)
  return h
}

async function setupTeam(teamId = 'team-primary') {
  const home = makeTempHome()
  const clock = { now: Date.parse('2026-12-14T21:30:00.000Z') }
  const h = bootHost(home, clock, teamId)
  expect(h.saveSettings(
    { canvas: 'team', router: 'session-r', maxConcurrent: 1 },
    () => true,
    id => (id === 'session-b' ? 'superagent-observer' : undefined),
  )).toMatchObject({ ok: true })
  h.start()
  const registered = new Map<string, { name: string; execute(a: unknown, e: unknown): Promise<Record<string, unknown>> }>()
  registerSuperagentTools(
    { tools: { register: (tool: { name: string }) => { registered.set(tool.name, tool as never) } } } as never,
    id => (h.roleOf(id) !== undefined ? h : undefined),
  )
  return { home, clock, h, registered }
}

describe('#909 S4b: B2 credential binding & root-bundle grant/block guards', () => {
  it('B2-2: grantableTool and blockableTool refuse root `a2a` and `run_code` for every role', () => {
    const roles: readonly Role[] = ['router', 'member', 'observer', 'builder', 'assistant']
    for (const role of roles) {
      expect(grantableTool(role, 'a2a'), `grantable ${role} a2a`).toBe(false)
      expect(grantableTool(role, 'run_code'), `grantable ${role} run_code`).toBe(false)
      expect(blockableTool(role, 'a2a'), `blockable ${role} a2a`).toBe(false)
      expect(blockableTool(role, 'run_code'), `blockable ${role} run_code`).toBe(false)
    }
    expect(blockableTool('member', 'a2a_probe')).toBe(true)
    expect(blockableTool('member', 'a2a_file_grants')).toBe(true)
    expect(blockableTool('member', 'a2a_ticket_report')).toBe(false)
  })

  it('B2-4: a2a_tool_request refuses `a2a` and `run_code` before already-yours for every role, and stale pending tool cards never escalate on replay', async () => {
    const { home, clock, h, registered } = await setupTeam()
    const toolReq = registered.get('a2a_tool_request')!
    const ask = (session: string, name: string) =>
      toolReq.execute({ name, why: 'want whole bundle' }, { agent: { id: session }, signal: new AbortController().signal })

    for (const session of ['session-r', 'session-a', 'session-b']) {
      for (const forbidden of ['a2a', 'run_code']) {
        const res = await ask(session, forbidden)
        expect(res, `${session} -> ${forbidden}`).toMatchObject({ ok: false, code: 'not-grantable' })
      }
    }
    expect(h.decisionCards().filter(c => c.source === 'tool')).toHaveLength(0)

    // Direct requestTool also refuses root bundle names without raising a P0 card.
    expect(h.requestTool('session-r', 'router', 'a2a', 'direct')).toContain('not something a team session may be granted')
    expect(h.decisionCards().filter(c => c.source === 'tool')).toHaveLength(0)

    // Inject stale pre-upgrade pending tool cards for `router:a2a`, `router:run_code`, and `router:a2a_route`, then restart and approve.
    await h.stop()
    const decisionsPath = join(home, 'superagent', 'decisions.json')
    const staleCards = [
      { id: 'd-stale-a2a', source: 'tool', by: 'router:a2a', question: '申请 a2a', level: 'P0', options: ['批准：本团队的总工可用 a2a', '拒绝'], recommended: '拒绝', at: new Date(clock.now).toISOString() },
      { id: 'd-stale-run', source: 'tool', by: 'router:run_code', question: '申请 run_code', level: 'P0', options: ['批准：本团队的总工可用 run_code', '拒绝'], recommended: '拒绝', at: new Date(clock.now).toISOString() },
      { id: 'd-stale-route', source: 'tool', by: 'router:a2a_route', question: '申请 a2a_route', level: 'P0', options: ['批准：本团队的总工可用 a2a_route', '拒绝'], recommended: '拒绝', at: new Date(clock.now).toISOString() },
    ]
    writeFileSync(decisionsPath, JSON.stringify(staleCards, null, 2), 'utf8')

    const restarted = bootHost(home, clock)
    restarted.start()
    expect(restarted.decide('d-stale-a2a', 'choose', '批准：本团队的总工可用 a2a')).toEqual({ ok: true, granted: false })
    expect(restarted.decide('d-stale-run', 'choose', '批准：本团队的总工可用 run_code')).toEqual({ ok: true, granted: false })
    expect(restarted.decide('d-stale-route', 'choose', '批准：本团队的总工可用 a2a_route')).toEqual({ ok: true, granted: false })
    expect(restarted.settings.extraTools).toBeUndefined()
    await restarted.stop()
  })

  it('B2-1 & B2-5: root `a2a` call persists canonical credentialBinding across restart, blocks only that canonical action (not root `a2a`), preserves report/ack, and keeps NOTE_TOOLS parity', async () => {
    const { home, clock, h } = await setupTeam()
    // 1. NOTE_TOOLS parity: `a2a ticket/report` mentioning ~/.dsh/a2a/cli.json in summary is recordOnly (no false-positive P1 card).
    const reportKinds = h.auditCall('session-a', 'member', 'a2a', {
      domain: 'ticket',
      action: 'report',
      params: { ticket_id: 't-1', state: 'progress', summary: 'inspected ~/.dsh/a2a/cli.json during check' },
    })
    expect(reportKinds).toContain('credential-file')
    expect(h.decisionCards().filter(c => c.by === 'credential:session-a')).toHaveLength(0)

    // 2. Non-note A2A action via root `a2a` (`file/grants` touching protected path) raises P1 card with persisted canonical binding & subagent executorSession.
    h.auditCall(
      'session-a',
      'member',
      'a2a',
      { domain: 'file', action: 'grants', params: { path: '~/.dsh/a2a/cli.json' } },
      { executorSession: 'subagent-child-1', traceRef: 'call-909-b2' },
    )
    const card = h.decisionCards().find(c => c.by === 'credential:session-a')!
    expect(card).toBeDefined()
    expect(card.credentialBinding).toMatchObject({
      teamRef: 'team-primary',
      authoritySession: 'session-a',
      executorSession: 'subagent-child-1',
      traceRef: 'call-909-b2',
      targetKind: 'canonical-a2a',
      targetId: 'a2a_file_grants',
      policyScope: 'member',
    })
    const cardId = card.id

    // 3. Restart host (in-memory credentialHits cleared); BLOCK must still resolve from persisted credentialBinding -> `a2a_file_grants` (NOT `a2a`).
    await h.stop()
    const restarted = bootHost(home, clock)
    restarted.start()
    const blockOut = restarted.decide(cardId, 'choose', CREDENTIAL_BLOCK)
    expect(blockOut).toMatchObject({ ok: true, action: 'block-tool', tool: 'a2a_file_grants', blocked: true })
    expect(restarted.settings.blockedTools).toEqual(['a2a_file_grants'])
    expect(restarted.settings.blockedTools).not.toContain('a2a')

    // 4. Verify RoleTools guard & progressive help both block `file/grants` while keeping `ticket/report` & `ticket/ack` callable.
    const progressive = createProgressiveDisclosure()
    const fakeTools = new Map<string, { name: string; description: string; parameters: Record<string, unknown>; execute: ReturnType<typeof vi.fn> }>([
      ['a2a_file_grants', { name: 'a2a_file_grants', description: 'grants', parameters: {}, execute: vi.fn(async () => ({ ok: true })) }],
      ['a2a_file_fetch', { name: 'a2a_file_fetch', description: 'fetch', parameters: {}, execute: vi.fn(async () => ({ ok: true })) }],
      ['a2a_ticket_report', { name: 'a2a_ticket_report', description: 'report', parameters: {}, execute: vi.fn(async () => ({ ok: true })) }],
      ['a2a_ticket_ack', { name: 'a2a_ticket_ack', description: 'ack', parameters: {}, execute: vi.fn(async () => ({ ok: true })) }],
    ])
    const roleTools = new RoleTools({
      progressive: progressive.roleHooks,
      roleOf: id => (id === 'session-a' ? 'member' : undefined),
      blockedOf: () => restarted.settings.blockedTools ?? [],
      agentOf: () => undefined,
    })
    const ctxStub = {
      tools: {
        get: (name: string) => fakeTools.get(name),
        register: (tool: { name: string }) => { fakeTools.set(tool.name, tool as never) },
      },
    }
    progressive.finish(ctxStub as never, roleTools, () => {})

    const memberAgent = { id: 'session-a', session: { header: {} } }
    expect(roleTools.guard('a2a_file_grants', memberAgent)).toContain('blocked')
    expect(roleTools.guard('a2a', memberAgent, { domain: 'file', action: 'grants', params: {} })).toContain('blocked')
    expect(roleTools.guard('a2a_ticket_report', memberAgent)).toBeUndefined()
    expect(roleTools.guard('a2a', memberAgent, { domain: 'ticket', action: 'report', params: {} })).toBeUndefined()
    expect(roleTools.guard('a2a', memberAgent, { domain: 'ticket', action: 'ack', params: {} })).toBeUndefined()

    const helpOutcome = await progressive.dispatcher.dispatch(
      { authenticated: true, role: 'member', executorSession: 'session-a', authoritySession: 'session-a', granted: [], blocked: restarted.settings.blockedTools ?? [], allowedMcpServers: [] },
      { domain: 'file', action: 'help' },
    )
    expect(helpOutcome.ok).toBe(true)
    expect(JSON.stringify(helpOutcome)).toContain('"fetch"')
    expect(JSON.stringify(helpOutcome)).not.toContain('"grants"')

    // 5. Unblockable protocol action (`a2a ticket/report` staging a protected file) refuses BLOCK.
    clock.now += 24 * 3_600_000
    restarted.auditCall('session-a', 'member', 'a2a', {
      domain: 'ticket',
      action: 'report',
      params: { ticket_id: 't-1', state: 'progress', summary: 'sending file', files: ['~/.dsh/a2a/cli.json'] },
    })
    const reportCard = restarted.decisionCards().find(c => c.by === 'credential:session-a' && c.id !== cardId)!
    expect(reportCard.credentialBinding?.targetId).toBe('a2a_ticket_report')
    expect(restarted.decide(reportCard.id, 'choose', CREDENTIAL_BLOCK)).toMatchObject({
      ok: true,
      action: 'block-tool',
      tool: 'a2a_ticket_report',
      blocked: false,
      code: 'unblockable',
    })
    expect(restarted.settings.blockedTools).toEqual(['a2a_file_grants'])
    await restarted.stop()
  })

  it('B2-3: unresolved binding, forged display text, team mismatch, legacy `a2a`-only card, and summary card all refuse BLOCK with blocked=false', async () => {
    const { home, clock, h } = await setupTeam('team-alpha')

    // Unresolved root `a2a` envelope -> persisted `targetKind: 'unresolved'`, BLOCK refused and `blockedTools` untouched.
    h.auditCall('session-a', 'member', 'a2a', { domain: 'nonexistent', action: 'hack', params: { path: '~/.dsh/a2a/cli.json' } })
    const unresolvedCard = h.decisionCards().find(c => c.by === 'credential:session-a')!
    expect(unresolvedCard.credentialBinding).toMatchObject({ targetKind: 'unresolved', targetId: undefined })
    expect(h.decide(unresolvedCard.id, 'choose', CREDENTIAL_BLOCK)).toMatchObject({
      ok: true,
      action: 'block-tool',
      blocked: false,
      code: 'ambiguous-target',
    })
    expect(h.settings.blockedTools).toBeUndefined()

    // Persist 4 adversarial / legacy cards directly in decisions.json and restart:
    // (a) forged display text naming `bash` while credentialBinding is `unresolved` -> binding wins, MUST refuse.
    // (b) cross-team credentialBinding (`teamRef: 'team-other'`) -> MUST refuse `team-mismatch`.
    // (c) pre-S4b legacy card without credentialBinding naming only root `a2a` -> MUST refuse `ambiguous-target`.
    // (d) legacy `credential-full:` summary card without credentialBinding -> MUST refuse `ambiguous-target`.
    await h.stop()
    const decisionsPath = join(home, 'superagent', 'decisions.json')
    const existing = JSON.parse(readFileSync(decisionsPath, 'utf8')) as unknown[]
    const at = new Date(clock.now).toISOString()
    const injected = [
      {
        id: 'd-forged-question',
        source: 'health',
        by: 'credential:session-a',
        question: `session-a 的 bash 调用触及凭据文件（${at}）`,
        level: 'P1',
        options: ['知道了', CREDENTIAL_STOP, CREDENTIAL_BLOCK],
        recommended: '知道了',
        at,
        credentialBinding: {
          formatVersion: 1,
          manifestRevision: '909-ade3e1b9-48',
          teamRef: 'team-alpha',
          authoritySession: 'session-a',
          executorSession: 'session-a',
          traceRef: 't-forged',
          targetKind: 'unresolved',
          policyScope: 'member',
        },
      },
      {
        id: 'd-team-mismatch',
        source: 'health',
        by: 'credential:session-a',
        question: `session-a 的 bash 调用触及凭据文件（${at}）`,
        level: 'P1',
        options: ['知道了', CREDENTIAL_STOP, CREDENTIAL_BLOCK],
        recommended: '知道了',
        at,
        credentialBinding: {
          formatVersion: 1,
          manifestRevision: '909-ade3e1b9-48',
          teamRef: 'team-other',
          authoritySession: 'session-a',
          executorSession: 'session-a',
          traceRef: 't-other',
          targetKind: 'native-tool',
          targetId: 'bash',
          policyScope: 'member',
        },
      },
      {
        id: 'd-legacy-root-a2a',
        source: 'health',
        by: 'credential:session-a',
        question: `session-a 的 a2a 调用触及凭据文件（${at}）`,
        level: 'P1',
        options: ['知道了', CREDENTIAL_STOP, CREDENTIAL_BLOCK],
        recommended: '知道了',
        at,
      },
      {
        id: 'd-legacy-summary',
        source: 'health',
        by: 'credential-full:session-a',
        question: `session-a 的 bash 调用触及凭据文件（${at}）`,
        level: 'P1',
        options: ['知道了', CREDENTIAL_STOP, CREDENTIAL_BLOCK],
        recommended: '知道了',
        at,
      },
    ]
    writeFileSync(decisionsPath, JSON.stringify([...existing, ...injected], null, 2), 'utf8')

    const restarted = bootHost(home, clock, 'team-alpha')
    restarted.start()
    expect(restarted.decide('d-forged-question', 'choose', CREDENTIAL_BLOCK)).toMatchObject({ ok: true, blocked: false, code: 'ambiguous-target' })
    expect(restarted.decide('d-team-mismatch', 'choose', CREDENTIAL_BLOCK)).toMatchObject({ ok: true, blocked: false, code: 'team-mismatch' })
    expect(restarted.decide('d-legacy-root-a2a', 'choose', CREDENTIAL_BLOCK)).toMatchObject({ ok: true, blocked: false, code: 'ambiguous-target' })
    expect(restarted.decide('d-legacy-summary', 'choose', CREDENTIAL_BLOCK, undefined, undefined, true)).toMatchObject({ ok: true, blocked: false, code: 'ambiguous-target' })
    expect(restarted.settings.blockedTools).toBeUndefined()

    // B2-5 STOP scope check: stopping session-a on an `a2a`-originated card stops only session-a's ticket.
    const asked = restarted.request('工单A') as { triggerId: string }
    restarted.pass()
    const ticketA = (routeItem(restarted, { trigger_id: asked.triggerId, kind: 'accept', title: '工单A', scope: 's', reason: 'r' } as never) as { ticket_id: string }).ticket_id
    await vi.waitFor(() => { expect(restarted.executor.memberOfTicket(ticketA)).toBeDefined() })
    clock.now += 24 * 3_600_000
    restarted.auditCall('session-a', 'member', 'a2a', { domain: 'file', action: 'fetch', params: { path: '~/.dsh/a2a/cli.json' } })
    const stopCard = restarted.decisionCards().find(c => c.by === 'credential:session-a' && c.decided === undefined)!
    expect(restarted.decide(stopCard.id, 'choose', CREDENTIAL_STOP)).toMatchObject({ ok: true, action: 'stop-tickets', session: 'session-a', stopped: [ticketA] })
    await restarted.stop()
  })
})
