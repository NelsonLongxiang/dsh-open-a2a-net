// @vitest-environment node
/**
 * #1242: a member whose only direct tool is the run_code transport. For it the two stop gates (a person's stop, an unread
 * decision card notice) judge each call its program makes, not the transport's entry, so it can still read its card and
 * report. A member that can call those tools directly keeps the entry shut.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { apply } from '../../src/index.ts'
import { RoleTools, transportOnly } from '../../src/superagent/host/role-tools.ts'

vi.setConfig({ testTimeout: 25_000 })

describe('#1242 the run_code transport and the stop gates', () => {
  const gated = (over: { halted?: string; notice?: boolean }, only: ((agent: unknown) => boolean) | null = () => true) => new RoleTools({
    ...(only !== null ? { transportOnlyOf: only } : {}),
    roleOf: id => id === 'session-m' ? 'member' : undefined,
    haltedOf: () => over.halted,
    cardNoticeOf: () => over.notice === true ? { ticketId: 't', cardId: 'd-1', notice: '[card notice]' } : undefined,
    agentOf: id => id === 'session-m' ? { id: 'session-m' } : undefined,
    logger: { warn: () => {} },
  })
  const member = { id: 'session-m' }, sub = { id: 'sub-1', session: { header: { parentSession: 'session-m' } } }

  for (const [name, over, said, allowed] of [
    ['a stopped ticket', { halted: 't-1' }, 'was stopped by a person', ['a2a_ticket_report', 'a2a_ticket_ack']],
    ['an unread card notice', { notice: true }, '[card notice]', ['a2a_ticket_read', 'a2a_ticket_report', 'a2a_ticket_ack']],
  ] as const) {
    it(`${name}: the transport opens, for the member and its subagent; the calls inside are judged as before`, () => {
      const tools = gated(over)
      for (const agent of [member, sub]) {
        expect(tools.guard('run_code', agent, { code: '' })).toBeUndefined()
        for (const ok of allowed) expect(tools.guard(ok, agent), ok).toBeUndefined()
        for (const refused of ['bash', 'edit', 'a2a_status']) expect(tools.guard(refused, agent), refused).toContain(said)
      }
    })
  }

  it('a seat that can call tools directly keeps the entry shut, as does a host that cannot say', () => {
    const asked: unknown[] = []
    for (const over of [{ halted: 't-1' }, { notice: true }]) {
      for (const only of [(agent: unknown) => { asked.push(agent); return false }, null]) {
        expect(gated(over, only).guard('run_code', member, { code: '' })).toBeDefined()
      }
      expect(gated(over, () => true).guard('run_code', undefined, { code: '' })).toBeUndefined()
    }
    // the question is about the calling agent itself, so a subagent is judged by its own tools
    expect(asked).toEqual([member, member])
    gated({ notice: true }, agent => { asked.push(agent); return false }).guard('run_code', sub, { code: '' })
    expect(asked.at(-1)).toBe(sub)
    // no gate in force: the transport opens for every seat, as before
    expect(gated({}, () => false).guard('run_code', member, { code: '' })).toBeUndefined()
  })

  it('reads the presentation from either runtime shape, and answers no when it cannot tell', () => {
    const agent = { id: 'a' }
    const mode = (value: string) => ({ modeFor: (scope: unknown) => scope === agent ? value : 'native' })
    expect(transportOnly(mode('ptc'), agent)).toBe(true)
    for (const other of ['native', 'both']) expect(transportOnly(mode(other), agent), other).toBe(false)
    const executor = (...names: string[]) => ({
      definitions: () => ['definitions'],
      selectExecutor: (scope: unknown) => ({ describe: (given: unknown) => ({ schemas: (scope === agent && Array.isArray(given) ? names : ['bash']).map(name => ({ name })) }) }),
    })
    expect(transportOnly(executor('run_code'), agent)).toBe(true)
    for (const names of [['run_code', 'a2a_ticket_read'], ['bash'], []]) expect(transportOnly(executor(...names), agent), names.join()).toBe(false)
    for (const unknown of [{}, { selectExecutor: () => ({}) }, { modeFor: () => { throw new Error('gone') } }, { definitions: () => [], selectExecutor: () => { throw new Error('unavailable') } }]) {
      expect(transportOnly(unknown, agent)).toBe(false)
    }
  })

  for (const mode of ['ptc', 'native'] as const) it(`through the production plugin, ${mode}: the entry ${mode === 'ptc' ? 'passes' : 'stays shut'} while the card is unread`, async () => {
    const routerId = 'session-rr124200001111'
    const memberId = 'session-mm124200002222'
    const routerAgent = { id: routerId, ctx: 'router-ctx', status: 'idle', inbox: { nextTurn: [], nextStep: [] } } as unknown as Agent
    const memberAgent = { id: memberId, ctx: 'member-ctx', status: 'idle', inbox: { nextTurn: [], nextStep: [] } } as unknown as Agent

    class FakeAgentsService extends Service {
      readonly list: Agent[] = [routerAgent, memberAgent]
      constructor(ctx: Context) { super(ctx, 'agents') }
      requireInitiator(): Agent { return memberAgent }
      roots(): Agent[] { return this.list }
      get(id: Agent['id']): Agent | undefined { return this.list.find(a => a.id === id) }
    }
    class FakeAgentPresets extends Service {
      constructor(ctx: Context) { super(ctx, 'agentPresets') }
      inspectCompositions(agentCtx: unknown): ReadonlyArray<{ id: string }> {
        return agentCtx === 'router-ctx' ? [{ id: 'superagent-router' }] : [{ id: 'superagent-member' }]
      }
    }
    class FakeWorkspaceRegistry extends Service {
      readonly archivedSessionIds: readonly string[] = []
      constructor(ctx: Context) { super(ctx, 'workspaceRegistry') }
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
    await ctx.plugin(FakeAgentPresets)
    await ctx.plugin(FakeWorkspaceRegistry)
    await ctx.plugin(FakeWebServer)

    const bashRan = vi.fn(() => 'ran')
    ctx.tools.register(defineTool({
      name: 'bash',
      description: 'test bash tool',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => String(value) },
      execute: async () => bashRan(),
    }))

    const home = mkdtempSync(join(tmpdir(), 'sa-1242-wire-'))
    const cardId = 'd-1125wire'
    const ticketId = 'tk-1125-wire'
    const nowIso = new Date().toISOString()
    mkdirSync(join(home, 'a2a', 'superagent'), { recursive: true })
    writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: [routerId, memberId] }), 'utf8')
    writeFileSync(join(home, 'a2a', 'canvas.json'), JSON.stringify({ teams: [{ name: 'wire-1125', members: [routerId, memberId] }] }), 'utf8')
    writeFileSync(join(home, 'a2a', 'superagent', 'settings.json'), JSON.stringify({
      canvas: 'wire-1125',
      router: routerId,
    }), 'utf8')
    writeFileSync(join(home, 'a2a', 'superagent', 'decisions.json'), JSON.stringify([{
      id: cardId,
      source: 'router',
      by: routerId,
      question: '按接线测试执行写入？',
      options: ['执行写入', '不做'],
      recommended: '执行写入',
      level: 'P0',
      at: nowIso,
      decided: { at: nowIso, text: '决定：不做', option: 1 },
    }]), 'utf8')
    writeFileSync(join(home, 'a2a', 'superagent', 'state.json'), JSON.stringify({
      v: 1,
      triggers: [],
      dispositions: [],
      threads: [],
      tickets: [{
        id: ticketId,
        title: `执行 ${cardId}`,
        decisionId: 'dec-wire-1125',
        mandate: { goal: `按 ${cardId} 写入`, scope: [], constraints: [], doneWhen: [] },
        channels: [],
        assignments: [{ id: 'asg-wire-1125', state: 'running', at: nowIso }],
        inputs: [{
          id: `card-notice:decided:${cardId}:1:${nowIso}`,
          kind: 'note',
          author: 'host',
          text: `[决策卡停手注] 卡 ${cardId} 已由属主决为「不做」，停止执行。`,
          at: nowIso,
        }],
        undelivered: [],
        createdAt: nowIso,
        updatedAt: nowIso,
        origin: { triggerId: 'tr-wire-1125', triggerIds: ['tr-wire-1125'] },
      }],
      decisions: [],
      outbox: [],
    }), 'utf8')
    writeFileSync(join(home, 'a2a', 'superagent', 'executor.json'), JSON.stringify({
      bindings: [{ member: memberId, ticketId, assignmentId: 'asg-wire-1125', at: nowIso }],
      parked: [],
      repos: {},
      ticketMembers: { [ticketId]: { member: memberId, named: true } },
    }), 'utf8')

    const fork = await ctx.plugin({
      name: 'a2a-wire-1125',
      inject: ['tools', 'systemPrompt', 'timer', 'agents', 'agentPresets', 'workspaceRegistry', 'webServer'],
      apply,
    }, {
      dshHome: home,
      session: 'wire-1125-node',
      team: 'wire-1125-node',
      sessionNodes: true,
      superagent: true,
      apiKey: 'wire-test-key',
      peers: [],
      delegates: [],
      cardTtlMs: 172_800_000,
    })
    ctx.emit('agent/created', { agent: routerAgent })
    ctx.emit('agent/created', { agent: memberAgent })

    // This dev copy of the runtime cannot mount its own PTC presentation, so the mode it reports is set here.
    if (mode === 'ptc') vi.spyOn(ctx.tools as unknown as { modeFor(scope: unknown): string }, 'modeFor').mockReturnValue('ptc')
    try {
      // The host keeps the name run_code for its own transport, so ask the production guards what it asks them: the
      // transport's entry, and the calls a program or the model makes.
      const runtime = ctx.tools as unknown as { guardReason(exec: unknown): string | undefined }
      const ask = (name: string, args: Record<string, unknown> = {}) => runtime.guardReason({ callId: name, name, arguments: args, agent: memberAgent })
      const entry = ask('run_code', { code: '' })
      if (mode === 'ptc') expect(entry).toBeUndefined()
      else expect(entry).toContain('[决策卡停手注]')
      expect(ask('bash')).toContain('[决策卡停手注]')
      expect(ask('a2a_ticket_read', { kind: 'card', card_id: cardId })).toBeUndefined()
      expect(bashRan).not.toHaveBeenCalled()
    } finally {
      fork.dispose()
    }
  })
})
