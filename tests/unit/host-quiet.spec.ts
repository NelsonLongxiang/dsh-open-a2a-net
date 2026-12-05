/**
 * #1048: `a2a_host_quiet` — member-readable, read-only host quietness check.
 * Covers non-observer member access, strict field allowlist, zero leakage of tokens/config/other-team session content,
 * three-zero counting semantics, and end-to-end plugin wiring.
 */
import { describe, expect, it, vi } from 'vitest'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { type ToolRunContext } from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mkdtempSync } from '../temp-dirs.ts'
import { apply } from '../../src/index.ts'
import { peerContentOf, toolTaint } from '../../src/node-self.ts'
import type { QueueRow } from '../../src/queue-guard.ts'
import { TaskLedger } from '../../src/task-ledger.ts'
import { RoleTools, memberBoundary, roleToolRefusal, type Role, type RoleAgent } from '../../src/superagent/host/role-tools.ts'
import {
  HOST_QUIET_FIELDS,
  buildHostQuietSnapshot,
  registerHostQuiet,
  type HostQuietAgent,
  type HostQuietSnapshot,
} from '../../src/tools/host-quiet.ts'

const id8 = (id: string): string => {
  const bare = id.replace(/^session-/, '')
  const imported = bare.match(/^import-([0-9a-fA-F]+)/)
  if (imported !== null) return `import-${imported[1]!.slice(0, 8)}`
  return bare.slice(0, 8)
}

describe('a2a_host_quiet (#1048)', () => {
  it('enforces the exact 5-field allowlist and leaks no tokens, config, messages, or other teams\' session content', () => {
    const secretToken = 'tok_live_secret_9876543210'
    const secretConfig = 'apiKey=super-secret-control-key'
    const otherTeamName = 'other-team-alpha'
    const otherTeamMessage = 'confidential other team prompt body'
    const otherSeatTitle = 'Finance Private Seat'
    const memberId = 'session-aaaa11112222333344445555'
    const otherRunningId = 'session-bbbb99998888777766665555'
    const archivedRunningId = 'session-cccc00001111222233334444'

    const liveRoots = new Map<string, HostQuietAgent>([
      [memberId, { id: memberId, status: 'idle', inbox: { nextTurn: [], nextStep: [] } }],
      [otherRunningId, {
        id: otherRunningId,
        status: 'running',
        inbox: {
          nextTurn: [{ content: [{ type: 'text', text: `${otherTeamMessage} ${secretToken}` }] }],
          nextStep: [{ content: [{ type: 'text', text: secretConfig }] }],
        },
        // Extra properties that must never bleed into the snapshot
        ...({ title: otherSeatTitle, team: otherTeamName, apiKey: secretToken, config: { secretConfig } } as Record<string, unknown>),
      }],
      [archivedRunningId, { id: archivedRunningId, status: 'running', inbox: { nextTurn: [{ text: 'archived' }], nextStep: [] } }],
    ])

    const rows: QueueRow[] = [
      {
        taskId: 'task-1',
        team: `host/${id8(otherRunningId)}`,
        peer: 'http://secret-peer.invalid:3080',
        status: 'pending',
        direction: 'inbound',
        receiptExpected: true,
        ...({ brief: `${otherTeamName}: ${otherTeamMessage} ${secretToken}` } as Record<string, unknown>),
      },
    ]

    const fixedNow = new Date('2026-12-04T06:00:00.000Z')
    const snap = buildHostQuietSnapshot({
      liveRoots,
      isArchived: id => id === archivedRunningId,
      id8,
      sessionTeamOf: agent => `host/${id8(String(agent.id))}`,
      ledgerRows: () => rows,
      inFlightCount: () => 2,
      now: () => fixedNow,
    })

    // Strict key allowlist
    expect(Object.keys(snap).sort()).toEqual([...HOST_QUIET_FIELDS].sort())
    expect(snap).toEqual({
      at: '2026-12-04T06:00:00.000Z',
      sessions: 2,
      running: ['bbbb9999'],
      queued: 2,
      inFlight: 2,
    })

    // Serialized output contains none of the sensitive values or full session IDs
    const serialized = JSON.stringify(snap)
    for (const forbidden of [
      secretToken,
      secretConfig,
      otherTeamName,
      otherTeamMessage,
      otherSeatTitle,
      memberId,
      otherRunningId,
      archivedRunningId,
      'secret-peer.invalid',
      'task-1',
    ]) {
      expect(serialized).not.toContain(forbidden)
    }

    // Purely local facts: never marked as peer content or taint
    expect(peerContentOf('a2a_host_quiet', snap)).toBe(false)
    expect(toolTaint('a2a_host_quiet', snap)).toBe('')
  })

  it('computes three-zero quietness accurately across ledger rows, inbox queues, cold/canvas queues, and executor queues', () => {
    const s1 = 'session-1111aaaa00000001'
    const s2 = 'session-2222bbbb00000002'
    const s3 = 'session-import-3333cccc00000003'
    const throwingAgent: HostQuietAgent = {
      id: 'session-4444dddd00000004',
      get status() { throw new Error('status unavailable') },
    }

    const liveRoots = new Map<string, HostQuietAgent>([
      [s1, { id: s1, status: 'idle', inbox: { nextTurn: [{}], nextStep: [] } }],
      [s2, { id: s2, status: 'running', inbox: { nextTurn: [], nextStep: [] } }],
      [s3, { id: s3, status: 'running' }],
      [String(throwingAgent.id), throwingAgent],
    ])

    const rows: QueueRow[] = [
      // Matched to s1 (same 1 item also in s1.inbox.nextTurn -> Math.max(1, 1) = 1, no double count)
      { taskId: 'q1', team: `host/${id8(s1)}`, peer: 'http://p', status: 'pending', direction: 'inbound', receiptExpected: true },
      // Answered row -> NOT queued
      { taskId: 'q2', team: `host/${id8(s1)}`, peer: 'http://p', status: 'pending', direction: 'inbound', receiptExpected: true, answeredAt: 1 },
      // Acknowledged row -> NOT queued
      { taskId: 'q3', team: `host/${id8(s1)}`, peer: 'http://p', status: 'pending', direction: 'inbound', receiptExpected: true, acknowledgedAt: 1 },
      // Dead row -> NOT queued
      { taskId: 'q4', team: `host/${id8(s2)}`, peer: 'http://p', status: 'dead', direction: 'inbound', receiptExpected: true },
      // Remote outbound row -> NOT queued on this host
      { taskId: 'q5', team: 'remote-team', peer: 'http://p', status: 'pending', direction: 'outbound', receiptExpected: true },
      // Local pending row targeting a canvas/cold team (unmatched by live session) -> counts +1
      { taskId: 'q6', team: 'canvas-ops', peer: 'local', status: 'pending', direction: 'outbound', receiptExpected: true },
      // Fire-and-forget pending inbound row (receiptExpected: false) -> NOT queued
      { taskId: 'q7', team: `host/${id8(s2)}`, peer: 'http://p', status: 'pending', direction: 'inbound', receiptExpected: false },
    ]

    const snap = buildHostQuietSnapshot({
      liveRoots,
      id8,
      sessionTeamOf: agent => `host/${id8(String(agent.id))}`,
      ledgerRows: () => rows,
      inFlightCount: () => 1,
      extraQueued: () => 2,
      now: () => new Date('2026-12-04T06:05:00.000Z'),
    })

    expect(snap).toEqual({
      at: '2026-12-04T06:05:00.000Z',
      sessions: 4,
      running: ['2222bbbb', 'import-3333cccc'],
      queued: 4, // s1: max(1, 1)=1 + canvas-ops: 1 + extraQueued: 2
      inFlight: 1,
    })

    // Quiet host reports all zeros
    const quiet = buildHostQuietSnapshot({
      liveRoots: new Map([[s1, { id: s1, status: 'idle', inbox: { nextTurn: [], nextStep: [] } }]]),
      id8,
      sessionTeamOf: agent => `host/${id8(String(agent.id))}`,
      ledgerRows: () => [],
      inFlightCount: () => 0,
      extraQueued: () => 0,
      now: () => new Date('2026-12-04T06:06:00.000Z'),
    })
    expect(quiet).toEqual({
      at: '2026-12-04T06:06:00.000Z',
      sessions: 1,
      running: [],
      queued: 0,
      inFlight: 0,
    })
  })

  it('allows non-observer members (and observers) at RoleTools and tool execution, while refusing unjoined non-members', async () => {
    // RoleTools policy: non-observer member and observer may call and see a2a_host_quiet; router/builder keep their allowlists
    expect(roleToolRefusal('member', 'a2a_host_quiet')).toBeUndefined()
    expect(roleToolRefusal('observer', 'a2a_host_quiet')).toBeUndefined()
    expect(memberBoundary('member', 'a2a_host_quiet')).toBe(false)
    expect(memberBoundary('observer', 'a2a_host_quiet')).toBe(false)
    expect(roleToolRefusal('router', 'a2a_host_quiet')).toContain('[superagent-role-tools]')
    expect(roleToolRefusal('builder', 'a2a_host_quiet')).toContain('[superagent-role-tools]')
    // Owner can still explicitly block it if desired
    expect(roleToolRefusal('member', 'a2a_host_quiet', {}, [], ['a2a_host_quiet'])).toContain('blocked')

    // RoleTools.sync does not hide a2a_host_quiet from a non-observer member
    const deniedBySync: string[][] = []
    const roles: Record<string, Role> = { 'session-mem00001': 'member' }
    const memberAgent: RoleAgent = {
      id: 'session-mem00001',
      ctx: {
        [Symbol('dsh.scope')]: {},
        tools: {
          get: name => (['a2a_host_quiet', 'a2a_route', 'bash'].includes(name) ? {} : undefined),
          restrict: filter => {
            if (filter.deny !== undefined) deniedBySync.push([...filter.deny])
            return () => {}
          },
        },
      },
    }
    const roleTools = new RoleTools({ roleOf: id => roles[id], agentOf: () => undefined, logger: { warn: () => {} } })
    roleTools.sync(memberAgent)
    expect(deniedBySync).toEqual([['a2a_route']])
    expect(roleTools.guard('a2a_host_quiet', memberAgent)).toBeUndefined()

    // Tool-level execution gate: team member passes; unjoined non-member fails closed; rendered output stays allowlisted
    const defs = new Map<string, {
      execute: (args: Record<string, never>, exec?: { agent?: { id: unknown } }) => Promise<HostQuietSnapshot>
      output: { render: (args: unknown, value: HostQuietSnapshot) => Array<{ type: string; text: string }> }
    }>()
    const memberId = 'session-mem00001aaaa'
    const unjoinedId = 'session-outsider9999'
    const liveRoots = new Map<string, HostQuietAgent>([
      [memberId, { id: memberId, status: 'running' }],
    ])

    registerHostQuiet({
      ctx: { tools: { register: (def: { name: string }) => { defs.set(def.name, def as never); return () => {} } } } as never,
      liveRoots,
      id8,
      sessionTeamOf: agent => `host/${id8(String(agent.id))}`,
      ledgerRows: () => [],
      inFlightCount: () => 0,
      isTeamMember: id => id === memberId,
      a2aJoinGateRefusal: exec => {
        if (exec?.agent !== undefined) throw new Error('你被禁止使用 a2a 网络：本会话未加入 A2A 网络')
      },
      now: () => new Date('2026-12-04T06:07:00.000Z'),
    })

    const tool = defs.get('a2a_host_quiet')
    expect(tool).toBeDefined()

    const memberOut = await tool!.execute({}, { agent: { id: memberId } })
    expect(Object.keys(memberOut).sort()).toEqual([...HOST_QUIET_FIELDS].sort())
    expect(memberOut).toEqual({
      at: '2026-12-04T06:07:00.000Z',
      sessions: 1,
      running: ['mem00001'],
      queued: 0,
      inFlight: 0,
    })

    const rendered = tool!.output.render({}, memberOut)[0]!.text
    expect(rendered).toContain('sessions=1')
    expect(rendered).toContain('running=mem00001')
    expect(rendered).toContain('queued=0')
    expect(rendered).toContain('inFlight=0')
    expect(rendered).not.toContain(memberId)

    await expect(tool!.execute({}, { agent: { id: unjoinedId } })).rejects.toThrow('你被禁止使用 a2a 网络')
  })

  it('wires a2a_host_quiet through plugin apply() with real join gate and allowlisted output', async () => {
    const memberId = 'session-aa11bb22cc33dd44'
    const otherId = 'session-ee55ff6677889900'
    const unjoinedId = 'session-00000000unjoined'
    const secretPayload = 'top-secret-other-team-payload-xyz'

    const memberAgent = { id: memberId, status: 'idle', inbox: { nextTurn: [], nextStep: [] } } as unknown as Agent
    const otherAgent = { id: otherId, status: 'running', inbox: { nextTurn: [{ text: secretPayload }], nextStep: [] } } as unknown as Agent

    class FakeAgentsService extends Service {
      readonly list: Agent[] = [memberAgent, otherAgent]
      constructor(ctx: Context) { super(ctx, 'agents') }
      requireInitiator(): Agent { throw new Error('no initiator in this fiber') }
      roots(): Agent[] { return this.list }
      get(id: Agent['id']): Agent | undefined { return this.list.find(a => a.id === id) }
    }

    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(FakeAgentsService)

    const home = mkdtempSync(join(tmpdir(), 'a2a-host-quiet-'))
    mkdirSync(join(home, 'a2a'), { recursive: true })
    writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: [memberId] }), 'utf8')
    apply(ctx, { dshHome: home, session: 'quiet-test', sessionNodes: true, apiKey: 'secret-control-api-key', peers: [], delegates: [], cardTtlMs: 172_800_000 })
    ctx.emit('agent/created', { agent: memberAgent })
    ctx.emit('agent/created', { agent: otherAgent })

    const tool = ctx.tools.get('a2a_host_quiet')
    expect(tool).toBeDefined()

    const execAs = (id: string): ToolRunContext => ({ signal: new AbortController().signal, agent: { id } }) as unknown as ToolRunContext
    const out = await tool!.execute({}, execAs(memberId)) as HostQuietSnapshot

    expect(Object.keys(out).sort()).toEqual([...HOST_QUIET_FIELDS].sort())
    expect(typeof out.at).toBe('string')
    expect(Number.isNaN(Date.parse(out.at))).toBe(false)
    expect(out.sessions).toBe(2)
    expect(out.running).toEqual(['ee55ff66'])
    expect(out.queued).toBe(1)
    expect(out.inFlight).toBe(0)

    const text = JSON.stringify(out)
    expect(text).not.toContain('secret-control-api-key')
    expect(text).not.toContain(secretPayload)
    expect(text).not.toContain(memberId)
    expect(text).not.toContain(otherId)

    await expect(tool!.execute({}, execAs(unjoinedId))).rejects.toThrow('你被禁止使用 a2a 网络')
  })

  it('keeps TaskLedger strictly read-only on overdue pending rows without mutating memory or rewriting tasks.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-host-quiet-ledger-'))
    const tasksFile = join(dir, 'tasks.json')
    let clock = 10_000
    const ledger = new TaskLedger(tasksFile, { staleTtlMs: 1_000, now: () => clock })
    const s1 = 'session-1111aaaa00000001'
    ledger.trackInbound('task-overdue-1', `host/${id8(s1)}`, 'caller', undefined, true)

    const liveRoots = new Map<string, HostQuietAgent>([
      [s1, { id: s1, status: 'idle', inbox: { nextTurn: [], nextStep: [] } }],
    ])

    // Fresh row counts as queued
    clock = 10_500
    const freshSnap = buildHostQuietSnapshot({
      liveRoots,
      id8,
      sessionTeamOf: agent => `host/${id8(String(agent.id))}`,
      ledgerRows: () => ledger.peek(),
      inFlightCount: () => 0,
      now: () => new Date(clock),
    })
    expect(freshSnap.queued).toBe(1)

    // Advance past staleTtlMs: peek() excludes the expired row without mutating in-memory state or writing tasks.json
    const bytesBefore = readFileSync(tasksFile, 'utf8')
    clock = 15_000
    const staleSnap = buildHostQuietSnapshot({
      liveRoots,
      id8,
      sessionTeamOf: agent => `host/${id8(String(agent.id))}`,
      ledgerRows: () => ledger.peek(),
      inFlightCount: () => 0,
      now: () => new Date(clock),
    })
    expect(staleSnap.queued).toBe(0)
    expect(readFileSync(tasksFile, 'utf8')).toBe(bytesBefore)
    expect((JSON.parse(readFileSync(tasksFile, 'utf8')) as { tasks: Array<{ status: string }> }).tasks[0]!.status).toBe('pending')

    // Rewinding clock proves the in-memory row itself was never flipped to dead by peek()
    clock = 10_500
    expect(ledger.peek()[0]!.status).toBe('pending')
  })

  it('allows an unjoined superagent team member through index.ts isTeamMember wiring while never sweeping tasks.json on disk', async () => {
    const memberId = 'session-mem1111122223333'
    const routerId = 'session-rtr4444455556666'
    const outsiderId = 'session-out7777788889999'

    const memberAgent = { id: memberId, status: 'idle', inbox: { nextTurn: [], nextStep: [] } } as unknown as Agent
    const routerAgent = { id: routerId, status: 'idle', inbox: { nextTurn: [], nextStep: [] } } as unknown as Agent

    class FakeAgentsService extends Service {
      readonly list: Agent[] = [memberAgent, routerAgent]
      constructor(ctx: Context) { super(ctx, 'agents') }
      requireInitiator(): Agent { throw new Error('no initiator in this fiber') }
      roots(): Agent[] { return this.list }
      get(id: Agent['id']): Agent | undefined { return this.list.find(a => a.id === id) }
    }

    vi.useFakeTimers()
    try {
      const bootAt = 1_700_000_000_000
      vi.setSystemTime(bootAt)

      const ctx = new Context()
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(TimerService)
      await ctx.plugin(FakeAgentsService)

      const home = mkdtempSync(join(tmpdir(), 'a2a-host-quiet-superagent-'))
      mkdirSync(join(home, 'a2a', 'superagent'), { recursive: true })
      // Deliberately leave joined.json empty: memberId is NOT joined, so access MUST pass through index.ts isTeamMember
      writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: [] }), 'utf8')
      writeFileSync(join(home, 'a2a', 'superagent', 'settings.json'), JSON.stringify({
        router: routerId,
        serves: {
          url: 'http://remote.invalid',
          key: 'A'.repeat(44),
          members: [memberId],
        },
      }), 'utf8')

      // Pre-populate tasks.json with a row that is fresh at boot (survives boot settlementEnforceBlockers)
      // and becomes overdue before a2a_host_quiet is called
      const tasksPath = join(home, 'a2a', 'tasks.json')
      writeFileSync(tasksPath, JSON.stringify({
        version: 1,
        tasks: [{
          taskId: 'task-overdue-e2e',
          team: `quiet-sa/${id8(memberId)}`,
          peer: 'http://peer.invalid',
          startedAt: bootAt,
          status: 'pending',
          direction: 'inbound',
          receiptExpected: true,
        }],
        archived: [],
      }), 'utf8')

      apply(ctx, {
        dshHome: home,
        session: 'quiet-sa',
        team: 'quiet-sa',
        sessionNodes: true,
        superagent: true,
        taskStaleTtlMs: 1_000,
        apiKey: 'secret-control-api-key',
        peers: [],
        delegates: [],
        cardTtlMs: 172_800_000,
      })
      ctx.emit('agent/created', { agent: memberAgent })
      ctx.emit('agent/created', { agent: routerAgent })

      const tool = ctx.tools.get('a2a_host_quiet')
      expect(tool).toBeDefined()

      const execAs = (id: string): ToolRunContext => ({ signal: new AbortController().signal, agent: { id } }) as unknown as ToolRunContext

      // While fresh: unjoined superagent team member succeeds via isTeamMember (kills Q6 & Q8) and sees queued=1
      const freshOut = await tool!.execute({}, execAs(memberId)) as HostQuietSnapshot
      expect(Object.keys(freshOut).sort()).toEqual([...HOST_QUIET_FIELDS].sort())
      expect(freshOut.sessions).toBe(2)
      expect(freshOut.running).toEqual([])
      expect(freshOut.queued).toBe(1)
      expect(freshOut.inFlight).toBe(0)

      // Advance clock past taskStaleTtlMs: a2a_host_quiet must report queued=0 WITHOUT sweeping or rewriting tasks.json
      const tasksBytesBefore = readFileSync(tasksPath, 'utf8')
      vi.setSystemTime(bootAt + 5_000)
      const staleOut = await tool!.execute({}, execAs(memberId)) as HostQuietSnapshot
      expect(staleOut.queued).toBe(0)
      expect(readFileSync(tasksPath, 'utf8')).toBe(tasksBytesBefore)
      expect((JSON.parse(readFileSync(tasksPath, 'utf8')) as { tasks: Array<{ status: string }> }).tasks[0]!.status).toBe('pending')

      // Unjoined router (roleOf === 'router', not 'member') and unjoined outsider are still refused
      await expect(tool!.execute({}, execAs(routerId))).rejects.toThrow('你被禁止使用 a2a 网络')
      await expect(tool!.execute({}, execAs(outsiderId))).rejects.toThrow('你被禁止使用 a2a 网络')
    } finally {
      vi.useRealTimers()
    }
  })
})
