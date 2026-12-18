/**
 * #282 follow-up: actionable `next` guidance across every remaining model tool and CLI refusal
 * from the repo-wide audit (everything outside #1469's top-10 batch).
 */
import { describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { selfUpdate, selfUpdateTool } from '../../src/node-self.ts'
import { NodeStore, QUOTA } from '../../src/node-store.ts'
import { createBlueprintHandlers, registerBuilderIssueTools } from '../../src/superagent/host/builder-tools.ts'
import { registerSuperagentTools, routeItem, splitRequest } from '../../src/superagent/host/tools.ts'
import { TeamMcpTools } from '../../src/superagent/host/team-mcp-tools.ts'
import { createProgressiveDisclosure } from '../../src/superagent/host/progressive-wiring.ts'
import { startUserServe } from '../../cli/user-serve.mjs'
import { collectPlan, planLines } from '../../cli/user-plan.mjs'
import { collectWindow, judgeHost, windowLines } from '../../cli/user-window.mjs'
import { doctorLines } from '../../cli/net-doctor.mjs'
import { cliEnv } from '../mesh/harness.ts'

const CLI = resolve('cli/a2a.mjs')
const execFileAsync = promisify(execFile)

async function runCli(args: string[], homeDir: string, extraEnv: Record<string, string> = {}): Promise<{ status: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], {
      env: { ...cliEnv(homeDir), ...extraEnv },
      encoding: 'utf8',
      timeout: 15_000,
    })
    return { status: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string }
    return { status: typeof e.code === 'number' ? e.code : 1, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '') }
  }
}

function captureTools() {
  const registered = new Map<string, any>()
  const ctx = {
    tools: {
      register: (tool: any) => {
        registered.set(tool.name, tool)
        return () => { registered.delete(tool.name) }
      },
      get: (name: string) => registered.get(name),
    },
  } as any
  return { ctx, registered }
}

describe('#282 remaining model tool refusals include actionable next', () => {
  it('node_update_self returns structured next on validation, taint queue, quota, and write errors, and renders it', () => {
    let taintedVia = ''
    let writesToday = 0
    const writeError = { ok: false as const, code: 'conflict', error: 'sha mismatch' }
    const deps = {
      store: {
        get: () => ({ prompt: { mutable_sha256: 'abc123' } }),
        versions: () => Array.from({ length: writesToday }, (_, i) => i + 1),
        version: () => ({ by: 'node:s1', at: '2026-12-18T00:00:00Z' }),
        writeLayer: () => writeError,
      },
      taint: { of: () => taintedVia, mark: () => {} },
      queue: { add: () => ({ ok: true, value: { id: 'q-42' } }) },
      events: () => [{ type: 'user/message', data: { source: { kind: 'user' } } }],
      now: () => '2026-12-18T01:00:00Z',
      onWritten: () => {},
    } as any

    const badSection = selfUpdate(deps, 'n1', 's1', {}, { section: 'nope', text: 'x', reason: 'r', expected_sha256: '' })
    expect(badSection.ok).toBe(false)
    if (!badSection.ok) expect(badSection.next).toMatch(/section/i)

    const badText = selfUpdate(deps, 'n1', 's1', {}, { section: '当前状态', text: 123, reason: 'r', expected_sha256: '' })
    expect(badText.ok).toBe(false)
    if (!badText.ok) expect(badText.next).toMatch(/string/i)

    const badReason = selfUpdate(deps, 'n1', 's1', {}, { section: '当前状态', text: 'ok', reason: '   ', expected_sha256: '' })
    expect(badReason.ok).toBe(false)
    if (!badReason.ok) expect(badReason.next).toMatch(/reason/i)

    taintedVia = 'a2a_route'
    const queued = selfUpdate(deps, 'n1', 's1', {}, { section: '当前状态', text: 'ok', reason: 'r', expected_sha256: '' })
    expect(queued.ok).toBe(false)
    if (!queued.ok) {
      expect(queued.code).toBe('queued')
      expect(queued.next).toContain('q-42')
    }

    taintedVia = ''
    writesToday = 100
    const quota = selfUpdate(deps, 'n1', 's1', {}, { section: '当前状态', text: 'ok', reason: 'r', expected_sha256: '' })
    expect(quota.ok).toBe(false)
    if (!quota.ok) {
      expect(quota.code).toBe('quota')
      expect(quota.next).toMatch(/UTC day|owner/i)
    }

    writesToday = 0
    const conflict = selfUpdate(deps, 'n1', 's1', {}, { section: '当前状态', text: 'ok', reason: 'r', expected_sha256: 'old' })
    expect(conflict.ok).toBe(false)
    if (!conflict.ok) {
      expect(conflict.code).toBe('conflict')
      expect(conflict.next).toContain('abc123')
    }

    const tool = selfUpdateTool(deps, 'n1', 's1') as any
    const rendered = tool.output.render({}, conflict)
    expect(rendered[0].text).toContain('下一步：')
    expect(rendered[0].text).toContain('abc123')
  })

  it('node_update_self maps real NodeStore writeLayer errors (reason>500, section/total quota, not-found, conflict) accurately', () => {
    const store = new NodeStore('')
    const created = store.create({ name: 'node-alpha', role: ['dev'], teams: ['dsh/canvas/t1'] }, 'owner')
    expect(created.ok).toBe(true)

    const deps = {
      store,
      taint: { of: () => '', mark: () => {} },
      queue: { add: () => ({ ok: true, value: { id: 'q-1' } }) },
      events: () => [{ type: 'user/message', data: { source: { kind: 'user' } } }],
      now: () => '2026-12-18T01:00:00Z',
      onWritten: () => {},
    } as any

    const sha0 = store.get('node-alpha')!.prompt.mutable_sha256

    // bad-request: reason > 500 chars must advise shortening reason, NOT trimming section text
    const longReason = selfUpdate(deps, 'node-alpha', 's1', {}, {
      section: '当前状态',
      text: 'short ok text',
      reason: 'r'.repeat(501),
      expected_sha256: sha0,
    })
    expect(longReason.ok).toBe(false)
    if (!longReason.ok) {
      expect(longReason.code).toBe('bad-request')
      expect(longReason.next).toMatch(/reason/i)
      expect(longReason.next).toContain('500')
      expect(longReason.next).not.toMatch(/Trim the section text/i)
    }

    // quota: single section exceeds QUOTA.mutableSection
    const tooLongSection = selfUpdate(deps, 'node-alpha', 's1', {}, {
      section: '当前状态',
      text: 'x'.repeat(QUOTA.mutableSection + 1),
      reason: 'section overflow',
      expected_sha256: sha0,
    })
    expect(tooLongSection.ok).toBe(false)
    if (!tooLongSection.ok) {
      expect(tooLongSection.code).toBe('quota')
      expect(tooLongSection.next).toContain(String(QUOTA.mutableSection))
      expect(tooLongSection.next).toContain(`expected_sha256="${sha0}"`)
    }

    // Populate 3 sections with 950 chars each (2850 total), then push 4th section with 200 chars -> exceeds QUOTA.mutable (3000)
    const fill1 = store.writeLayer('node-alpha', 'mutable', {
      当前状态: 'a'.repeat(950),
      执行要点: 'b'.repeat(950),
      已知陷阱: 'c'.repeat(950),
    }, { expectedSha: sha0, reason: 'seed three sections', by: 'owner', via: 'host-face' })
    expect(fill1.ok).toBe(true)
    const sha1 = store.get('node-alpha')!.prompt.mutable_sha256
    expect(sha1).not.toBe('')

    const totalQuota = selfUpdate(deps, 'node-alpha', 's1', {}, {
      section: '当前重点',
      text: 'd'.repeat(200),
      reason: 'combined overflow',
      expected_sha256: sha1,
    })
    expect(totalQuota.ok).toBe(false)
    if (!totalQuota.ok) {
      expect(totalQuota.code).toBe('quota')
      expect(totalQuota.error).toContain('in total')
      expect(totalQuota.next).toContain(String(QUOTA.mutable))
      expect(totalQuota.next).toMatch(/combined mutable layer/i)
      expect(totalQuota.next).toContain(`expected_sha256="${sha1}"`)
    }

    // conflict: stale expected_sha256 returns real current sha in next
    const casConflict = selfUpdate(deps, 'node-alpha', 's1', {}, {
      section: '当前重点',
      text: 'ok',
      reason: 'stale sha',
      expected_sha256: 'stale-sha',
    })
    expect(casConflict.ok).toBe(false)
    if (!casConflict.ok) {
      expect(casConflict.code).toBe('conflict')
      expect(casConflict.current_sha256).toBe(sha1)
      expect(casConflict.next).toContain(`expected_sha256="${sha1}"`)
    }

    // not-found: missing node
    const missingNode = selfUpdate(deps, 'ghost-node', 's1', {}, {
      section: '当前状态',
      text: 'ok',
      reason: 'missing',
      expected_sha256: '',
    })
    expect(missingNode.ok).toBe(false)
    if (!missingNode.ok) {
      expect(missingNode.code).toBe('not-found')
      expect(missingNode.next).toMatch(/Nodes page/i)
    }
  })

  it('builder blueprint & issue tools return actionable next on every refusal path', async () => {
    const bpHandlers = createBlueprintHandlers(
      id => id === 'builder-1',
      {
        staffing: () => ({
          submit: async () => ({ ok: false, code: 'invalid-op', error: 'bad op' }),
          get: (id: string) => id === 'bp-done' ? { id: 'bp-done', by: { session: 'builder-1' }, state: 'applied', at: '2026-12-18T00:00:00Z', ops: [], cards: {} } : undefined,
          withdraw: () => ({ ok: false, code: 'not-awaiting', error: 'already ended' }),
        }) as any,
        personMessage: () => undefined,
      },
    )

    const notBuilder = await bpHandlers.propose({}, { agent: { id: 'other' } })
    expect(notBuilder.ok).toBe(false)
    expect(typeof notBuilder.next).toBe('string')
    expect(notBuilder.next).toMatch(/superagent-builder/i)

    const badSubmit = await bpHandlers.propose({ summary: 's', ops: [] }, { agent: { id: 'builder-1' } })
    expect(badSubmit.ok).toBe(false)
    expect(badSubmit.next).toMatch(/superagent_blueprint_propose/i)

    const noBp = await bpHandlers.apply({ id: 'missing' }, { agent: { id: 'builder-1' } })
    expect(noBp.ok).toBe(false)
    expect(noBp.next).toMatch(/superagent_blueprint_propose/i)

    const notAwaiting = await bpHandlers.apply({ id: 'bp-done' }, { agent: { id: 'builder-1' } })
    expect(notAwaiting.ok).toBe(false)
    expect(notAwaiting.next).toMatch(/superagent_org_read/i)

    const withdrawErr = await bpHandlers.withdraw({ id: 'bp-done' }, { agent: { id: 'builder-1' } })
    expect(withdrawErr.ok).toBe(false)
    expect(withdrawErr.next).toMatch(/awaiting/i)

    const { ctx, registered } = captureTools()
    registerBuilderIssueTools(ctx, id => id === 'builder-1', {
      gh: async () => { throw new Error('auth failed') },
      repos: () => ['org/repo'],
      personMessage: () => undefined,
    })
    const propose = registered.get('superagent_issue_propose')
    const file = registered.get('superagent_issue_file')

    const badRepo = await propose.execute({ repo: 'bad/repo', title: 't', body: 'b' }, { agent: { id: 'builder-1' } })
    expect(badRepo.ok).toBe(false)
    expect(badRepo.next).toContain('org/repo')

    const badTitle = await propose.execute({ repo: 'org/repo', title: '', body: 'b' }, { agent: { id: 'builder-1' } })
    expect(badTitle.ok).toBe(false)
    expect(badTitle.next).toMatch(/title/i)

    const okDraft = await propose.execute({ repo: 'org/repo', title: 'bug', body: 'details' }, { agent: { id: 'builder-1' } })
    expect(okDraft.ok).toBe(true)

    const noOwnerMsg = await file.execute({ id: okDraft.id }, { agent: { id: 'builder-1' } })
    expect(noOwnerMsg.ok).toBe(false)
    expect(noOwnerMsg.code).toBe('not-the-owner')
    expect(noOwnerMsg.next).toMatch(/superagent_issue_file/i)

    const missingDraft = await file.execute({ id: 'is-nope' }, { agent: { id: 'builder-1' } })
    expect(missingDraft.ok).toBe(false)
    expect(missingDraft.next).toMatch(/superagent_issue_propose/i)
  })

  it('superagent role tools (routeItem, splitRequest, router/member/observer guards) attach actionable next', async () => {
    const fakeHost = {
      routerSession: 'router-1',
      validateDecisionCards: () => ({ ok: true, ids: [] }),
      routerDecided: () => {},
      engine: {
        candidate: () => undefined,
        requestStrength: () => 'explicit',
      },
      teamRepos: () => new Map([['org/a', []]]),
      memberListLine: () => 'members: m1',
      resolveMember: () => undefined,
      membersProfiled: () => true,
      splits: { isSplitting: () => false },
      named: { namedIn: () => undefined },
      askedIn: () => false,
      wrongId: (k: string, id: string) => `unknown ${k} ${id}`,
      roleOf: () => 'other',
      toolRoleOf: () => 'member',
      isObserver: () => false,
      isAssistant: () => false,
      assistantUserOffered: () => false,
      grantedTools: () => [],
      settings: { blockedTools: ['shell_exec'] },
      ticket: () => undefined,
    } as any

    const rMissing = routeItem(fakeHost, {})
    expect(rMissing.ok).toBe(false)
    expect(rMissing.next).toMatch(/trigger_id/i)

    const rBadKind = routeItem(fakeHost, { trigger_id: 'tr-1', kind: 'bogus', reason: 'why' })
    expect(rBadKind.ok).toBe(false)
    expect(rBadKind.next).toMatch(/accept.*attach/i)

    const sMissing = splitRequest(fakeHost, {})
    expect(sMissing.ok).toBe(false)
    expect(sMissing.next).toMatch(/superagent_split/i)

    const sNotAsked = splitRequest(fakeHost, {
      trigger_id: 'tr-1',
      asked: 'split it',
      reason: 'r',
      parts: [{ title: 'p1', scope: 's1' }, { title: 'p2', scope: 's2' }],
    })
    expect(sNotAsked.ok).toBe(false)
    expect(sNotAsked.code).toBe('not-asked')
    expect(sNotAsked.next).toMatch(/superagent_route/i)

    const { ctx, registered } = captureTools()
    registerSuperagentTools(ctx, () => fakeHost)

    const notRouterRes = await registered.get('superagent_route').execute({ items: [] }, { agent: { id: 'not-router' } })
    expect(notRouterRes.ok).toBe(false)
    expect(notRouterRes.code).toBe('not-router')
    expect(notRouterRes.next).toMatch(/a2a_whoami/i)

    const badReadKind = await registered.get('superagent_read').execute({ kind: 'nope' }, { agent: { id: 'router-1' } })
    expect(badReadKind.ok).toBe(false)
    expect(badReadKind.next).toMatch(/superagent_read/i)

    const badReplyPurpose = await registered.get('superagent_reply').execute({ purpose: 'bogus', text: 'hi' }, { agent: { id: 'router-1' } })
    expect(badReplyPurpose.ok).toBe(false)
    expect(badReplyPurpose.next).toMatch(/superagent_reply/i)

    const badScope = await registered.get('superagent_rules_propose').execute({ scope: 'bad', reason: 'r' }, { agent: { id: 'router-1' } })
    expect(badScope.ok).toBe(false)
    expect(badScope.next).toMatch(/team.*dispatch/i)

    const notObserver = await registered.get('a2a_decision_propose').execute({ question: 'q?', options: ['a', 'b'], recommended: 'a', reason: 'r' }, { agent: { id: 'router-1' } })
    expect(notObserver.ok).toBe(false)
    expect(notObserver.next).toMatch(/a2a_whoami/i)

    const rootReq = await registered.get('a2a_tool_request').execute({ name: 'a2a', why: 'all' }, { agent: { id: 'm1' } })
    expect(rootReq.ok).toBe(false)
    expect(rootReq.code).toBe('not-grantable')
    expect(rootReq.next).toMatch(/specific tool/i)

    const blockedReq = await registered.get('a2a_tool_request').execute({ name: 'shell_exec', why: 'need' }, { agent: { id: 'm1' } })
    expect(blockedReq.ok).toBe(false)
    expect(blockedReq.code).toBe('blocked')
    expect(blockedReq.next).toMatch(/a2a_ticket_report/i)

    const teamMsgDenied = await registered.get('a2a_team_message').execute({ to: 'm2', message_id: 'msg-1' }, { agent: { id: 'm1' } })
    expect(teamMsgDenied.ok).toBe(false)
    expect(teamMsgDenied.next).toMatch(/peer_channel/i)

    const userDenied = await registered.get('a2a_user').execute({ command: 'help' }, { agent: { id: 'm1' } })
    expect(userDenied.ok).toBe(false)
    expect(userDenied.next).toMatch(/assistant scope/i)

    const revokeDenied = await registered.get('a2a_decision_decide').execute({ card_id: 'g1', revoke_grant: true, option: 'revoke', reason: '' }, { agent: { id: 'm1' } })
    expect(revokeDenied.ok).toBe(false)
    expect(revokeDenied.next).toMatch(/observer/i)

    const ackDenied = await registered.get('a2a_ticket_ack').execute({ trigger_id: 'tr1', text: 'ok' }, { agent: { id: 'router-1' } })
    expect(ackDenied.ok).toBe(false)
    expect(ackDenied.next).toMatch(/a2a_whoami/i)
  })

  it('team MCP proxy tools and progressive root `a2a` tool attach actionable next on refusal', async () => {
    const { ctx, registered } = captureTools()
    const fakeTeam = {
      mcp: {
        status: () => [{ name: 'ygl' }],
        offered: () => [{ name: 'read', description: 'read data', inputSchema: { type: 'object', properties: {} } }],
      },
    } as any
    const mcpTools = new TeamMcpTools(ctx, () => undefined, () => [fakeTeam], { warn: () => {} })
    mcpTools.refresh()
    const [toolName] = mcpTools.names()
    const mcpTool = registered.get(toolName!)
    const notTeam = await mcpTool.execute({}, { agent: { id: 's1' } })
    expect(notTeam.ok).toBe(false)
    expect(notTeam.code).toBe('not-team')
    expect(notTeam.next).toMatch(/a2a_whoami/i)

    const p = captureTools()
    p.ctx.tools.register({ name: 'a2a_ticket_read', execute: async () => ({ ok: true }) })
    p.ctx.tools.register({ name: 'a2a_whoami', execute: async () => ({ ok: true }) })
    const pd = createProgressiveDisclosure()
    pd.finish(p.ctx, {
      dispatchContextOf: () => ({ role: 'member', granted: [], blocked: [], allowedMcpServers: [], peerMessage: false }),
      setProgressive: () => {},
    } as any, () => {})
    const root = p.registered.get('a2a')
    expect(root).toBeDefined()

    const unauth = await root.execute({ action: 'help' }, {})
    expect(unauth.ok).toBe(false)
    expect(unauth.code).toBe('unauthenticated')
    expect(unauth.next).toMatch(/authenticated agent session/i)

    const unknownAct = await root.execute({ domain: 'nope', action: 'nope' }, { agent: { id: 's1' } })
    expect(unknownAct.ok).toBe(false)
    expect(unknownAct.next).toMatch(/help/i)
  })
})

describe('#282 remaining CLI refusals include actionable next', () => {
  it('user-serve and user-serve-events attach actionable next to JSON error responses', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-282-serve-'))
    const tokenFile = join(dir, 'user-serve.token')
    const redirectServer = createServer((_req, res) => {
      res.writeHead(302, { Location: 'http://127.0.0.1:1/elsewhere' })
      res.end()
    })
    await new Promise<void>(r => redirectServer.listen(0, '127.0.0.1', () => r()))
    const redirectPort = (redirectServer.address() as { port: number }).port

    const hangingRes: Array<import('node:http').ServerResponse> = []
    const slowServer = createServer((_req, res) => {
      hangingRes.push(res)
    })
    await new Promise<void>(r => slowServer.listen(0, '127.0.0.1', () => r()))
    const slowPort = (slowServer.address() as { port: number }).port

    // Allocate and immediately close a loopback port so connections fail with ECONNREFUSED.
    const deadServer = createServer((_req, res) => res.end())
    await new Promise<void>(r => deadServer.listen(0, '127.0.0.1', () => r()))
    const deadPort = (deadServer.address() as { port: number }).port
    await new Promise<void>(r => deadServer.close(() => r()))

    const daemon = await startUserServe({
      port: 0,
      tokenFile,
      readBook: () => ({
        homes: {
          [`http://127.0.0.1:${String(redirectPort)}`]: { name: 'redir', token: 'dshod_aaaaaaaaaaaaaaaaaaaaaaaa', expiresAt: null },
          [`http://127.0.0.1:${String(slowPort)}`]: { name: 'slow', token: 'dshod_dddddddddddddddddddddddd', expiresAt: null },
          [`http://127.0.0.1:${String(deadPort)}`]: { name: 'down', token: 'dshod_eeeeeeeeeeeeeeeeeeeeeeee', expiresAt: null },
          'http://127.0.0.1:1': { name: 'dup', token: 'dshod_bbbbbbbbbbbbbbbbbbbbbbbb', expiresAt: null },
          'http://127.0.0.1:2': { name: 'dup', token: 'dshod_cccccccccccccccccccccccc', expiresAt: null },
        },
      }),
    })
    const token = readFileSync(tokenFile, 'utf8').trim()
    const auth = { Authorization: `Bearer ${token}` }

    try {
      const unauth = await fetch(`${daemon.url}/nodes`).then(r => r.json()) as Record<string, unknown>
      expect(unauth.ok).toBe(false)
      expect(unauth.code).toBe('unauthorized')
      expect(unauth.next).toMatch(/token-file|Bearer/i)

      const notFound = await fetch(`${daemon.url}/nope`, { headers: auth }).then(r => r.json()) as Record<string, unknown>
      expect(notFound.ok).toBe(false)
      expect(notFound.code).toBe('not-found')
      expect(notFound.next).toMatch(/GET \/nodes/i)

      const badMethod = await fetch(`${daemon.url}/nodes`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}' }).then(r => r.json()) as Record<string, unknown>
      expect(badMethod.ok).toBe(false)
      expect(badMethod.code).toBe('method-not-allowed')
      expect(badMethod.next).toMatch(/HTTP method/i)

      const badJson = await fetch(`${daemon.url}/nodes/redir/decisions`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{bad' }).then(r => r.json()) as Record<string, unknown>
      expect(badJson.ok).toBe(false)
      expect(badJson.code).toBe('bad-json')
      expect(badJson.next).toMatch(/JSON object/i)

      const unknownNode = await fetch(`${daemon.url}/nodes/missing/sessions`, { headers: auth }).then(r => r.json()) as Record<string, unknown>
      expect(unknownNode.ok).toBe(false)
      expect(unknownNode.code).toBe('unknown-node')
      expect(unknownNode.next).toMatch(/user pair|GET \/nodes/i)

      const dupNode = await fetch(`${daemon.url}/nodes/dup/sessions`, { headers: auth }).then(r => r.json()) as Record<string, unknown>
      expect(dupNode.ok).toBe(false)
      expect(dupNode.code).toBe('ambiguous-node')
      expect(dupNode.next).toMatch(/unique name/i)

      const redir = await fetch(`${daemon.url}/nodes/redir/sessions`, { headers: auth }).then(r => r.json()) as Record<string, unknown>
      expect(redir.ok).toBe(false)
      expect(redir.code).toBe('upstream-redirect')
      expect(redir.next).toMatch(/direct final URL/i)

      const unreachable = await fetch(`${daemon.url}/nodes/down/sessions`, { headers: auth }).then(r => r.json()) as Record<string, unknown>
      expect(unreachable.ok).toBe(false)
      expect(unreachable.code).toBe('upstream-unreachable')
      expect(unreachable.next).toMatch(/a2a-net user nodes.*a2a-net status/i)

      const badEventsParam = await fetch(`${daemon.url}/events?mode=bogus`, { headers: auth }).then(r => r.json()) as Record<string, unknown>
      expect(badEventsParam.ok).toBe(false)
      expect(badEventsParam.code).toBe('bad-param')
      expect(badEventsParam.next).toMatch(/mode=sse\|poll/i)

      const eventsUnknown = await fetch(`${daemon.url}/nodes/missing/events`, { headers: auth }).then(r => r.json()) as Record<string, unknown>
      expect(eventsUnknown.ok).toBe(false)
      expect(eventsUnknown.code).toBe('unknown-node')
      expect(eventsUnknown.next).toMatch(/GET \/nodes|user pair/i)

      const pollTimeoutRes = await fetch(`${daemon.url}/nodes/slow/events?mode=poll&timeoutMs=50`, { headers: auth })
      expect(pollTimeoutRes.status).toBe(504)
      const pollTimeout = await pollTimeoutRes.json() as Record<string, unknown>
      expect(pollTimeout.ok).toBe(false)
      expect(pollTimeout.code).toBe('poll-timeout')
      expect(pollTimeout.next).toMatch(/timeoutMs.*GET \/nodes.*a2a-net status/i)
    } finally {
      for (const res of hangingRes) res.destroy()
      await daemon.close()
      await new Promise<void>(r => redirectServer.close(() => r()))
      await new Promise<void>(r => slowServer.close(() => r()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('user-plan, user-window, and net-doctor attach actionable next to failure rows and terminal output', async () => {
    const plan = await collectPlan({
      bases: ['http://127.0.0.1:19999'],
      plan: 'p-1',
      path: '/__dsh_a2a/superagent/builder',
      read: async () => ({ ok: false, code: 'unreachable', error: 'ECONNREFUSED' }),
    })
    expect(plan.ok).toBe(false)
    expect((plan.nodes[0] as any).next).toMatch(/a2a-net user state/i)
    expect(planLines(plan).join('\n')).toContain('next:')

    const nowMs = Date.UTC(2026, 11, 18, 12, 0, 0)
    const badHost = judgeHost({ ok: false, home: 'http://127.0.0.1:19999', code: 'unreachable', error: 'down' }, nowMs)
    expect(badHost.verdict).toBe('UNKNOWN')
    expect((badHost as any).next).toMatch(/a2a-net user state/i)

    const cleanDays = Array.from({ length: 7 }, (_, i) => {
      const d = new Date(nowMs - (i + 1) * 86_400_000).toISOString().slice(0, 10)
      return { day: d, legacy: 0, unbound: 0, boundMiss: 0 }
    })
    const cleanBody = {
      version: '0.8.0',
      boundMissRecent: [],
      originClaimSources: { since: '2026-12-01T00:00:00Z', sources: [], uncountable: [], dropped: 0 },
      originClaimWindow: { since: '2026-12-01', zeroStreakDays: 7, persisted: true, days: cleanDays },
    }
    const drainingDays = cleanDays.map((d, i) => i === 0 ? { ...d, unbound: 2 } : d)
    const drainingHost = judgeHost({
      ok: true,
      home: 'http://127.0.0.1:19998',
      body: {
        ...cleanBody,
        originClaimWindow: { since: '2026-12-01', zeroStreakDays: 0, persisted: true, days: drainingDays },
      },
    }, nowMs)
    expect(drainingHost.verdict).toBe('DRAINING')
    expect((drainingHost as any).next).toMatch(/Fix or drain.*7 clean UTC days.*a2a-net user window/i)

    const unverifiedWin = await collectWindow({
      bases: ['http://127.0.0.1:19997'],
      expected: null,
      read: async () => ({ ok: true, home: 'http://127.0.0.1:19997', body: cleanBody }),
      now: () => nowMs,
    })
    expect(unverifiedWin.verdict).toBe('UNVERIFIED')
    expect((unverifiedWin as any).next).toMatch(/--expect.*a2a-net user window --all --expect/i)

    const win = await collectWindow({
      bases: ['http://127.0.0.1:19999'],
      expected: null,
      read: async () => ({ ok: false, home: 'http://127.0.0.1:19999', code: 'unreachable', error: 'down' }),
      now: () => nowMs,
    })
    expect(win.ok).toBe(false)
    expect((win as any).next).toMatch(/Resolve every DRAINING or UNKNOWN/i)
    expect(windowLines(win).join('\n')).toContain('next:')

    const doc = doctorLines({
      rows: [],
      pairedHosts: { ok: false, code: 'corrupt-json' },
      peerCheck: { peer: 'http://127.0.0.1:19998', status: 'unreachable', error: 'ECONNREFUSED' },
    }, 'http://127.0.0.1:19999').join('\n')
    expect(doc).toContain('next: check host file permissions')
    expect(doc).toContain('next: verify the peer host is running')
  })

  it('CLI serve and a2a.mjs remaining subcommands print actionable next lines on stderr', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-282-cli-'))
    try {
      const badServe = await runCli(['serve', '--config', join(dir, 'nope.json')], dir)
      expect(badServe.status).toBe(2)
      expect(badServe.stderr).toMatch(/\[serve\] next: verify the file exists and holds valid JSON.*a2a-net serve --config/)

      const emptySkillsDir = join(dir, 'empty-skills')
      const noSkills = await runCli(['skills', '--root', emptySkillsDir], dir)
      expect(noSkills.status).toBe(1)
      expect(noSkills.stderr).toMatch(/\[skills\] next: check A2A_CLI_HOME.*a2a-net skills/)

      const badTokFile = join(dir, 'bad.tok')
      writeFileSync(badTokFile, 'not-a-delegate-token\n', 'utf8')
      const badImport = await runCli(['user', 'import', '--token-file', badTokFile, '--home', 'http://127.0.0.1:19999'], dir)
      expect(badImport.status).toBe(1)
      expect(badImport.stderr).toContain('[user] next:')

      const emptyExpect = join(dir, 'expect.txt')
      writeFileSync(emptyExpect, '# comment only\n', 'utf8')
      const badExpect = await runCli(['user', 'window', '--expect', emptyExpect], dir)
      expect(badExpect.status).toBe(1)
      expect(badExpect.stderr).toContain('[user] next:')

      const initRes = await runCli(['init', 'tester'], dir)
      expect(initRes.status).toBe(0)

      const tooMany = await runCli(['file', 'send', ...Array.from({ length: 17 }, (_, i) => `f${String(i)}`), 'dsh/11111111'], dir)
      expect(tooMany.status).toBe(1)
      expect(tooMany.stderr).toContain('[file send] next:')

      const srv404 = createServer((_req, res) => {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end('{}')
      })
      await new Promise<void>(r => srv404.listen(0, '127.0.0.1', () => r()))
      const port404 = (srv404.address() as { port: number }).port
      try {
        const noSa = await runCli(['superagent', 'state', '--home', `http://127.0.0.1:${String(port404)}`], dir)
        expect(noSa.status).toBe(1)
        expect(noSa.stderr).toContain('[superagent] next:')
      } finally {
        await new Promise<void>(r => srv404.close(() => r()))
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('every a2a-net CLI command and model tool name cited in remaining CLI/tool next hints is real', () => {
    // Derive real CLI commands directly from cli/a2a.mjs dispatch rather than a hand-written table.
    const cliSrc = readFileSync(resolve('cli/a2a.mjs'), 'utf8')
    const topCommands = new Set<string>()
    for (const m of cliSrc.matchAll(/if\s*\(\s*cmd\s*===\s*'([a-z-]+)'/g)) {
      topCommands.add(m[1]!)
    }
    expect(topCommands.size).toBeGreaterThanOrEqual(15)

    function extractSubcommands(fnName: string): Set<string> {
      const start = cliSrc.indexOf(`function ${fnName}(`)
      expect(start, `missing ${fnName} in cli/a2a.mjs`).toBeGreaterThanOrEqual(0)
      const tail = cliSrc.slice(start + 1)
      const nextCmd = tail.search(/\n(?:async )?function cmd[A-Z]/)
      const slice = nextCmd >= 0 ? cliSrc.slice(start, start + 1 + nextCmd) : cliSrc.slice(start)
      const subs = new Set<string>()
      for (const m of slice.matchAll(/sub\s*(?:===|!==)\s*'([a-z-]+)'/g)) subs.add(m[1]!)
      return subs
    }
    const userSubs = extractSubcommands('cmdUser')
    const superagentSubs = extractSubcommands('cmdSuperagent')
    const fileSubs = new Set<string>()
    const fileStart = cliSrc.indexOf("if (cmd === 'file')")
    const fileSlice = cliSrc.slice(fileStart, cliSrc.indexOf('\n  if (cmd ===', fileStart + 1))
    for (const m of fileSlice.matchAll(/sub\s*===\s*'([a-z-]+)'/g)) fileSubs.add(m[1]!)
    const piSubs = extractSubcommands('cmdPi')
    expect(userSubs.has('window')).toBe(true)
    expect(userSubs.has('state')).toBe(true)
    expect(fileSubs.has('send')).toBe(true)
    expect(piSubs.has('install')).toBe(true)

    // Scan ALL `a2a-net <cmd> [sub]` citations across touched CLI & src files (not just same-line `next`).
    const cliFiles = [
      'cli/a2a.mjs', 'cli/user-serve.mjs', 'cli/user-serve-events.mjs',
      'cli/user-plan.mjs', 'cli/user-window.mjs', 'cli/net-doctor.mjs', 'cli/serve.mjs',
      'src/node-self.ts', 'src/sdk/user.ts', 'src/tools/info.ts',
    ]
    let cliRefsChecked = 0
    for (const rel of cliFiles) {
      const src = readFileSync(resolve(rel), 'utf8')
      for (const m of src.matchAll(/\ba2a-net\s+([a-z-]+)(?:\s+([a-z-]+))?/g)) {
        const cmd = m[1]!
        const sub = m[2]
        // Ignore non-command prose labels (`a2a-net node on ...`, `a2a-net mailbox <handle>:`, `[a2a-net cli report]`).
        if ((cmd === 'node' && (sub === 'on' || sub === undefined)) || cmd === 'mailbox' || cmd === 'cli') continue
        cliRefsChecked++
        expect(topCommands.has(cmd), `${rel}: unknown CLI command a2a-net ${cmd}`).toBe(true)
        if (cmd === 'user' && sub !== undefined && !sub.startsWith('-')) {
          expect(userSubs.has(sub), `${rel}: unknown user subcommand a2a-net user ${sub}`).toBe(true)
        }
        if (cmd === 'superagent' && sub !== undefined && !sub.startsWith('-')) {
          expect(superagentSubs.has(sub), `${rel}: unknown superagent subcommand a2a-net superagent ${sub}`).toBe(true)
        }
        if (cmd === 'file' && sub !== undefined && !sub.startsWith('-')) {
          expect(fileSubs.has(sub), `${rel}: unknown file subcommand a2a-net file ${sub}`).toBe(true)
        }
        if (cmd === 'pi' && sub !== undefined && !sub.startsWith('-')) {
          expect(piSubs.has(sub), `${rel}: unknown pi subcommand a2a-net pi ${sub}`).toBe(true)
        }
      }
    }
    expect(cliRefsChecked).toBeGreaterThan(20)

    // Derive real registered model tool names from src/ and verify every tool name cited in `next` strings exists.
    const toolDefFiles = [
      'src/tools/info.ts', 'src/tools/act.ts', 'src/tools/files.ts',
      'src/tools/host-quiet.ts', 'src/tools/task-read.ts',
      'src/node-self.ts',
      'src/superagent/host/tools.ts', 'src/superagent/host/builder-tools.ts',
    ]
    const registeredTools = new Set<string>(['a2a', 'a2a_ticket_ack', 'a2a_ticket_handback'])
    for (const rel of toolDefFiles) {
      const src = readFileSync(resolve(rel), 'utf8')
      for (const m of src.matchAll(/\bname:\s*'((?:a2a|superagent|node_update_self)[a-z_]*)'/g)) {
        registeredTools.add(m[1]!)
      }
    }
    expect(registeredTools.size).toBeGreaterThanOrEqual(30)

    const toolNextFiles = [
      'src/node-self.ts', 'src/tools/info.ts',
      'src/superagent/host/tools.ts', 'src/superagent/host/builder-tools.ts',
      'src/superagent/host/team-mcp-tools.ts', 'src/superagent/host/progressive-wiring.ts',
    ]
    let toolRefsChecked = 0
    for (const rel of toolNextFiles) {
      const src = readFileSync(resolve(rel), 'utf8')
      for (const m of src.matchAll(/next\s*:\s*(?:'([^']*)'|`([^`]*)`)|return\s+(?:'([^']*)'|`([^`]*)`)/g)) {
        const text = m[1] ?? m[2] ?? m[3] ?? m[4] ?? ''
        for (const tm of text.matchAll(/\b((?:a2a_|superagent_|node_update_self)[a-z0-9_]*)\b/g)) {
          const cited = tm[1]!
          toolRefsChecked++
          expect(registeredTools.has(cited), `${rel}: unknown tool name "${cited}" in next hint "${text}"`).toBe(true)
        }
      }
    }
    expect(toolRefsChecked).toBeGreaterThan(20)
  })
})
