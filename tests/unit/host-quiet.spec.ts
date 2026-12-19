/**
 * #1048: `a2a_host_quiet` — member-readable, read-only host quietness check.
 * Covers non-observer member access, strict field allowlist, zero leakage of tokens/config/other-team session content,
 * three-zero counting semantics, and end-to-end plugin wiring.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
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

// A plugin booted with `superagent: true` otherwise starts this machine's `ygl-trees db init` and does not wait for it: when
// this file runs alone it outlives the run and creates the run's ygl home again after the global teardown removed it.
vi.mock('../../src/superagent/host/ygl-home.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/superagent/host/ygl-home.ts')>()
  return { ...actual, ensureTeamYglHome: async () => 'present', ensureTeamYglProject: async () => 'present',
    startWhenYglKnown: (start: () => void, d: Parameters<typeof actual.startWhenYglKnown>[1]) => actual.startWhenYglKnown(start, { ...d, read: async () => '0.126.0' }) }
})
const yglSpawns = vi.hoisted(() => [] as string[])
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const execFile = (...args: Parameters<typeof actual.execFile>) => {
    const command = [args[0], ...(Array.isArray(args[1]) ? args[1] : [])].join(' ')
    if (command.includes('ygl-trees')) yglSpawns.push(command)
    return actual.execFile(...args)
  }
  return { ...actual, default: { ...actual, execFile }, execFile }
})
afterEach(() => { expect(yglSpawns.splice(0), 'this file must start no ygl-trees process').toEqual([]) })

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

  it('computes three-zero quietness accurately across ledger rows, inbox queues, sessionNodes, cold/canvas queues, and executor queues', () => {
    const s1 = 'session-1111aaaa00000001'
    const s2 = 'session-zzzzbbbb00000002'
    const s3 = 'session-import-3333cccc00000003'
    const sNodeOnly = 'session-0000node00000005'
    const sNodeArchived = 'session-9999arch00000006'
    const throwingAgent: HostQuietAgent = {
      id: 'session-4444dddd00000004',
      get status() { throw new Error('status unavailable') },
    }

    // Deliberately insert higher id8 ('zzzzbbbb') before lower id8 ('0000node' / 'import-3333cccc') to pin running.sort() (Q17)
    const liveRoots = new Map<string, HostQuietAgent>([
      [s2, { id: s2, status: 'running', inbox: { nextTurn: [], nextStep: [] } }],
      [s1, { id: s1, status: 'idle', inbox: { nextTurn: [{}, {}], nextStep: [] } }],
      [s3, { id: s3, status: 'running' }],
      [String(throwingAgent.id), throwingAgent],
    ])
    // Unit-level sessionNodes-only entries: active node counts toward sessions/running/queued (Q7); archived node is excluded (Q8)
    const sessionNodes = new Map<string, HostQuietAgent>([
      [sNodeOnly, { id: sNodeOnly, status: 'running', inbox: { nextTurn: [{}], nextStep: [] } }],
      [sNodeArchived, { id: sNodeArchived, status: 'running', inbox: { nextTurn: [{}, {}], nextStep: [] } }],
    ])

    const rows: QueueRow[] = [
      // Matched to s1 ONLY via deliveredTo (different team alias) while s1 inbox has 2 items -> max(1, 2)=2 (pins Q12)
      { taskId: 'q1', team: 'alias-team', deliveredTo: `host/${id8(s1)}`, peer: 'http://p', status: 'pending', direction: 'inbound', receiptExpected: true },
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
      sessionNodes,
      isArchived: id => id === sNodeArchived,
      id8,
      sessionTeamOf: agent => `host/${id8(String(agent.id))}`,
      ledgerRows: () => rows,
      inFlightCount: () => 1,
      extraQueued: () => 2,
      now: () => new Date('2026-12-04T06:05:00.000Z'),
    })

    expect(snap).toEqual({
      at: '2026-12-04T06:05:00.000Z',
      sessions: 5, // 4 liveRoots + 1 active sessionNodeOnly (archived sessionNode excluded)
      running: ['0000node', 'import-3333cccc', 'zzzzbbbb'],
      queued: 6, // s1: max(1, 2)=2 + sNodeOnly: 1 + canvas-ops: 1 + extraQueued: 2
      inFlight: 1,
    })

    // Defensive clamping: negative extraQueued (Q14) and NaN inFlightCount (Q16) clamp to 0
    const clamped = buildHostQuietSnapshot({
      liveRoots: new Map([[s1, { id: s1, status: 'idle', inbox: { nextTurn: [], nextStep: [] } }]]),
      id8,
      sessionTeamOf: agent => `host/${id8(String(agent.id))}`,
      ledgerRows: () => [],
      inFlightCount: () => Number.NaN,
      extraQueued: () => -5,
      now: () => new Date('2026-12-04T06:06:00.000Z'),
    })
    expect(clamped).toEqual({
      at: '2026-12-04T06:06:00.000Z',
      sessions: 1,
      running: [],
      queued: 0,
      inFlight: 0,
    })
  })

  it('excludes answered and acknowledged ledger rows from queued even when the target session inbox is empty (#1048 / #1050 r4 Q2-Q3)', () => {
    const s1 = 'session-5555eeee00000001'
    const emptyRoots = new Map<string, HostQuietAgent>([
      [s1, { id: s1, status: 'idle', inbox: { nextTurn: [], nextStep: [] } }],
    ])
    const team = `host/${id8(s1)}`
    const snapshot = (ledgerRows: readonly QueueRow[]) => buildHostQuietSnapshot({
      liveRoots: emptyRoots,
      id8,
      sessionTeamOf: () => team,
      ledgerRows: () => ledgerRows,
      inFlightCount: () => 0,
      now: () => new Date('2026-12-06T00:00:00.000Z'),
    })

    // Answered-only row on an empty-inbox session must report queued: 0 (pins Q2 without inbox max() masking)
    expect(snapshot([
      { taskId: 'ans-1', team, peer: 'http://p', status: 'pending', direction: 'inbound', receiptExpected: true, answeredAt: 1 },
    ]).queued).toBe(0)

    // Acknowledged-only row on an empty-inbox session must report queued: 0 (pins Q3 without inbox max() masking)
    expect(snapshot([
      { taskId: 'ack-1', team, peer: 'http://p', status: 'pending', direction: 'inbound', receiptExpected: true, acknowledgedAt: 1 },
    ]).queued).toBe(0)

    // Both answered and acknowledged together still report queued: 0, while a live pending control row reports queued: 1
    expect(snapshot([
      { taskId: 'ans-2', team, peer: 'http://p', status: 'pending', direction: 'inbound', receiptExpected: true, answeredAt: 1 },
      { taskId: 'ack-2', team, peer: 'http://p', status: 'pending', direction: 'inbound', receiptExpected: true, acknowledgedAt: 1 },
    ]).queued).toBe(0)
    expect(snapshot([
      { taskId: 'live-1', team, peer: 'http://p', status: 'pending', direction: 'inbound', receiptExpected: true },
    ]).queued).toBe(1)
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

  it('counts one pending ledger row once with two same-team sessions through plugin apply() (gh#1048 gap 2)', async () => {
    const firstId = 'session-1a1a1a1a00000001'
    const secondId = 'session-2b2b2b2b00000002'
    const agents = [firstId, secondId].map(id => ({ id, status: 'idle', inbox: { nextTurn: [], nextStep: [] } }) as unknown as Agent)

    class FakeAgentsService extends Service {
      readonly list: Agent[] = agents
      constructor(ctx: Context) { super(ctx, 'agents') }
      requireInitiator(): Agent { throw new Error('no initiator in this fiber') }
      roots(): Agent[] { return this.list }
      get(id: Agent['id']): Agent | undefined { return this.list.find(a => a.id === id) }
    }

    // Both sessions are on one team, and each answers to its own `<team>/<id8>` face: a row names at most one of them.
    const row = (taskId: string, addressed: string, deliveredTo?: string) => ({
      taskId, team: addressed, ...(deliveredTo !== undefined ? { deliveredTo } : {}), peer: 'http://peer.invalid',
      startedAt: Date.now(), status: 'pending', direction: 'inbound', receiptExpected: true,
    })
    const first = `pair/${id8(firstId)}`
    // The three shapes a delivery books: to the session's own face; to the bare team or a canvas team, delivered to one
    // member; and to a canvas team no live session has taken.
    const cases = [
      [row('direct', first)],
      [row('bare', 'pair', first)],
      [row('canvas', 'pair/canvas/Ops@abcd1234', first)],
      [row('waiting', 'pair/canvas/Ops@abcd1234')],
    ]
    for (const rows of cases) {
      const ctx = new Context()
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(TimerService)
      await ctx.plugin(FakeAgentsService)
      const home = mkdtempSync(join(tmpdir(), 'a2a-host-quiet-pair-'))
      mkdirSync(join(home, 'a2a'), { recursive: true })
      writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: [firstId, secondId] }), 'utf8')
      writeFileSync(join(home, 'a2a', 'tasks.json'), JSON.stringify({ version: 1, tasks: rows, archived: [] }), 'utf8')
      apply(ctx, { dshHome: home, session: 'pair', team: 'pair', sessionNodes: true, apiKey: 'secret-control-api-key', peers: [], delegates: [], cardTtlMs: 172_800_000 })
      for (const agent of agents) ctx.emit('agent/created', { agent })

      const exec = { signal: new AbortController().signal, agent: { id: firstId } } as unknown as ToolRunContext
      const out = await ctx.tools.get('a2a_host_quiet')!.execute({}, exec) as HostQuietSnapshot
      expect(out.sessions).toBe(2)
      expect(out.queued, rows[0]!.taskId).toBe(1)
    }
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
    const peeked = ledger.peek()
    expect(peeked[0]!.status).toBe('pending')
    // Mutating a peek() snapshot row must not mutate ledger memory (pins L3 shallow clone)
    ;(peeked[0] as { status: string }).status = 'dead'
    expect(ledger.list()[0]!.status).toBe('pending')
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

  it('wires non-zero inFlightRoutes (I5), superagent executor queued (I3), and workspaceRegistry isArchived (I4) through plugin apply()', async () => {
    const memberId = 'session-aa11111122223333'
    const routerId = 'session-rr44444455556666'
    const callerId = 'session-ca22222233334444'
    const archivedId = 'session-ar77777788889999'
    const coldTargetId = 'session-cc00000011112222'

    const memberAgent = { id: memberId, status: 'idle', inbox: { nextTurn: [], nextStep: [] } } as unknown as Agent
    const routerAgent = { id: routerId, status: 'idle', inbox: { nextTurn: [], nextStep: [] } } as unknown as Agent
    const callerAgent = { id: callerId, status: 'idle', inbox: { nextTurn: [], nextStep: [] } } as unknown as Agent
    const archivedAgent = {
      id: archivedId,
      status: 'running',
      inbox: { nextTurn: [{ text: 'archived-only' }], nextStep: [] },
    } as unknown as Agent

    let releaseWake!: (result: { error: { message: string } }) => void
    let markWakeStarted!: () => void
    const onWakeStarted = new Promise<void>(resolve => { markWakeStarted = resolve })

    class FakeAgentsService extends Service {
      readonly list: Agent[] = [memberAgent, routerAgent, callerAgent, archivedAgent]
      constructor(ctx: Context) { super(ctx, 'agents') }
      requireInitiator(): Agent { return callerAgent }
      roots(): Agent[] { return this.list }
      get(id: Agent['id']): Agent | undefined { return this.list.find(a => a.id === id) }
    }
    class FakeWorkspaceRegistry extends Service {
      readonly archivedSessionIds: readonly string[] = [archivedId]
      constructor(ctx: Context) { super(ctx, 'workspaceRegistry') }
    }
    class FakeSessionController extends Service {
      constructor(ctx: Context) { super(ctx, 'sessionController') }
      resolveAgent(): Promise<{ error: { message: string } }> {
        markWakeStarted()
        return new Promise(resolve => { releaseWake = resolve })
      }
    }
    class FakeWebServer extends Service {
      constructor(ctx: Context) { super(ctx, 'webServer') }
      register(): () => void { return () => {} }
    }

    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(FakeAgentsService)
    await ctx.plugin(FakeWorkspaceRegistry)
    await ctx.plugin(FakeSessionController)
    await ctx.plugin(FakeWebServer)

    const home = mkdtempSync(join(tmpdir(), 'a2a-host-quiet-wiring-'))
    mkdirSync(join(home, 'a2a', 'superagent'), { recursive: true })
    // callerId & coldTargetId are joined (non-superagent) and share a canvas team so callerId can route to coldTargetId and suspend in inFlightRoutes
    writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: [callerId, coldTargetId] }), 'utf8')
    writeFileSync(join(home, 'a2a', 'canvas.json'), JSON.stringify({ teams: [{ name: 'wire-ops', members: [callerId, coldTargetId] }] }), 'utf8')
    // Paused superagent team with one persisted pending assignment so team.executor.queued().length === 1 (pins I3)
    writeFileSync(join(home, 'a2a', 'superagent', 'settings.json'), JSON.stringify({
      router: routerId,
      paused: true,
      serves: {
        url: 'http://remote.invalid',
        key: 'A'.repeat(44),
        members: [memberId],
      },
    }), 'utf8')
    writeFileSync(join(home, 'a2a', 'superagent', 'state.json'), JSON.stringify({
      v: 1,
      triggers: [],
      dispositions: [],
      threads: [],
      tickets: [{
        id: 'tk-queued-wiring',
        title: 'queued assignment in executor',
        decisionId: 'dec-1',
        mandate: { goal: 'verify executor queue wiring', scope: [], constraints: [], doneWhen: [] },
        channels: [],
        assignments: [{ id: 'asg-queued-wiring', state: 'pending', createdAt: '2026-12-04T06:00:00.000Z' }],
        inputs: [],
        undelivered: [],
        createdAt: '2026-12-04T06:00:00.000Z',
        updatedAt: '2026-12-04T06:00:00.000Z',
      }],
      decisions: [],
      outbox: [],
    }), 'utf8')

    apply(ctx, {
      dshHome: home,
      session: 'quiet-wire',
      team: 'quiet-wire',
      sessionNodes: true,
      superagent: true,
      apiKey: 'secret-control-api-key',
      peers: [],
      delegates: [],
      cardTtlMs: 172_800_000,
    })
    ctx.emit('agent/created', { agent: memberAgent })
    ctx.emit('agent/created', { agent: routerAgent })
    ctx.emit('agent/created', { agent: callerAgent })
    ctx.emit('agent/created', { agent: archivedAgent })

    const quietTool = ctx.tools.get('a2a_host_quiet')
    const routeTool = ctx.tools.get('a2a_route')
    expect(quietTool).toBeDefined()
    expect(routeTool).toBeDefined()

    const execAs = (agent: Agent): ToolRunContext => ({ signal: new AbortController().signal, agent }) as unknown as ToolRunContext

    // Start a real local async route to the shared canvas team whose only other member is coldTargetId;
    // dispatchLocal registers inFlightRoutes before awaiting wakeColdTeam -> sessionController.resolveAgent
    const pendingRoute = routeTool!.execute(
      { team: 'quiet-wire/canvas/wire-ops', message: 'ping while waking', async: true },
      execAs(callerAgent),
    )
    const raced = await Promise.race([
      onWakeStarted.then(() => 'woke' as const),
      pendingRoute.then(res => ({ early: res })),
    ])
    expect(raced).toBe('woke')

    try {
      const busy = await quietTool!.execute({}, execAs(memberAgent)) as HostQuietSnapshot
      // I4: archivedAgent (running + 1 inbox item) must be excluded -> sessions=3, running=[]
      expect(busy.sessions).toBe(3)
      expect(busy.running).toEqual([])
      // I3: superagent executor's queued assignment contributes +1 to queued
      expect(busy.queued).toBe(1)
      // I5: active in-flight route contributes +1 to inFlight
      expect(busy.inFlight).toBe(1)
    } finally {
      releaseWake({ error: { message: 'test-release' } })
      await pendingRoute
    }

    // Once the route settles, inFlight drops back to 0 while the paused executor ticket remains queued
    const settled = await quietTool!.execute({}, execAs(memberAgent)) as HostQuietSnapshot
    expect(settled.sessions).toBe(3)
    expect(settled.running).toEqual([])
    expect(settled.queued).toBe(1)
    expect(settled.inFlight).toBe(0)
  })
})
