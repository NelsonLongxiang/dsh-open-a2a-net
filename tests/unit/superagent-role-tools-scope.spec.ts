/**
 * superagent v4 acceptance finding: on a real host a member's work tools (bash, read…) come from its agent preset, an
 * ANCESTOR scope, which the tool registry's global view does not show. Restricting to the role's tools as the global view
 * sees them hid every work tool. The restriction must read the agent's own scope. Real ToolRuntime and real scopes here.
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { createScope } from '@deepseek-ai/dsh-scope'
import { RoleTools, TEAM_TOOLS, roleTools, scopeKeyOf, toolNames, toolSourceOf, type Role, type RoleAgent } from '../../src/superagent/host/role-tools.ts'
import { ToolsOf030 } from '../mesh/harness.ts'

const tool = (name: string) => defineTool({ name, description: name, parameters: {}, output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: name }] }, execute: async () => ({ ok: true }) })

async function host(Tools: typeof ToolRuntime = ToolRuntime) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(Tools)
  // Global tools: what the a2a plugin registers.
  for (const name of ['a2a_ticket_report', 'a2a_file_fetch', 'a2a_route', 'superagent_route']) ctx.tools.register(tool(name))
  // The agent preset: its own scope, contributing the work tools and a session tool.
  const presetKey = {}
  const preset = createScope(ctx, presetKey)
  const presetTools = preset.ctx.get('tools') as Context['tools']
  for (const name of ['bash', 'read', 'edit', 'subagent']) presetTools.register(tool(name))
  // The session agent, under the preset (the agent object is its own scope key, as in DSH).
  const agent = { id: 'session-m1' } as { id: string; ctx?: Context }
  const scope = createScope(ctx, agent, { parent: presetKey })
  // The agent's context: its scope (the key rides the prototype chain) with the tool registry bound to it, as DSH injects it.
  agent.ctx = Object.create(scope.ctx, { tools: { value: scope.ctx.get('tools') } }) as Context
  return { ctx, agent: agent as unknown as RoleAgent & { ctx: Context }, key: agent as object, presetTools }
}

describe('role tool visibility reads the agent\'s own scope', () => {
  it('finds the scope key on the agent context', async () => {
    const { agent, key } = await host()
    expect(scopeKeyOf(agent.ctx)).toBe(key)
    expect(scopeKeyOf({})).toBeUndefined()
  })

  it('a member keeps its preset\'s work tools and loses the rest; the global view alone would have hidden them', async () => {
    const { ctx, agent, key } = await host()
    // The trap: the global view sees no preset tool.
    expect(ctx.tools.get('bash')).toBeUndefined()
    expect(ctx.tools.get('bash', key)).toBeDefined()
    const roles = new RoleTools({ roleOf: id => (id === 'session-m1' ? 'member' : undefined), agentOf: () => undefined, logger: { warn: () => {} } })
    roles.sync(agent)
    const visible = (name: string): boolean => ctx.tools.get(name, key) !== undefined
    expect(['bash', 'read', 'edit', 'a2a_ticket_report', 'a2a_file_fetch'].filter(visible)).toEqual(['bash', 'read', 'edit', 'a2a_ticket_report', 'a2a_file_fetch'])
    expect(['subagent', 'a2a_route', 'superagent_route'].filter(visible)).toEqual([])
  })

  it.each([['the host up to DSH 0.2.2', ToolRuntime], ['DSH 0.3.0', ToolsOf030]])('the router gets the team memory whose server was up only after its tools were narrowed (%s)', async (_, Tools) => {
    const { ctx, agent, key, presetTools } = await host(Tools as typeof ToolRuntime)
    // With every team tool there, nothing else has the router's list made again.
    for (const name of roleTools('router')) if (TEAM_TOOLS.includes(name) && ctx.tools.get(name) === undefined) ctx.tools.register(tool(name))
    const roles = new RoleTools({ roleOf: () => 'router', agentOf: () => undefined, yglInstalled: () => true, logger: { warn: () => {} } })
    const memory = (): string[] => ['mcp__ygl__read', 'mcp__ygl__trees', 'mcp__ygl__write'].filter(name => ctx.tools.get(name, key) !== undefined)
    roles.sync(agent)
    for (const name of ['mcp__ygl__read', 'mcp__ygl__trees', 'mcp__ygl__write']) presetTools.register(tool(name))
    expect(memory()).toEqual([])
    roles.sync(agent)
    expect(memory()).toEqual(['mcp__ygl__read', 'mcp__ygl__trees'])
  })

  it('the router sees its superagent tools and its reads (owner 2026-11-18), nothing that writes or runs', async () => {
    const { ctx, agent, key } = await host()
    const roles = new RoleTools({ roleOf: () => 'router', agentOf: () => undefined, logger: { warn: () => {} } })
    roles.sync(agent)
    expect(['bash', 'read', 'a2a_route', 'a2a_ticket_report', 'superagent_route'].filter(name => ctx.tools.get(name, key) !== undefined)).toEqual(['read', 'superagent_route'])
  })

  it('without a scope key nothing is hidden (the guard still refuses), and it says so', async () => {
    const warned: string[] = []
    const roles = new RoleTools({ roleOf: () => 'member', agentOf: () => undefined, logger: { warn: (f, ...a) => { warned.push([f, ...a].join(' ')) } } })
    let restricted = false
    roles.sync({ id: 'x', ctx: { tools: { get: () => ({}), restrict: () => { restricted = true; return () => {} } } } })
    expect(restricted).toBe(false)
    expect(warned.join()).toContain('guarded, not hidden')
  })
})

describe('a session in code mode on DSH 0.3.0, where the registry answers with run_code alone (#1450)', () => {
  it.each<[Role | undefined, readonly string[]]>([
    ['router', ['read', 'superagent_route']],
    ['assistant', ['a2a_file_fetch', 'mcp__market__action', 'read']],
    [undefined, ['a2a_file_fetch', 'a2a_route', 'bash', 'edit', 'mcp__market__action', 'mcp__other__action', 'read', 'subagent']],
  ])('%s: it is restricted by the tools it has', async (role, left) => {
    const { ctx, agent, key } = await host(ToolsOf030)
    for (const name of ['mcp__market__action', 'mcp__other__action']) ctx.tools.register(tool(name))
    const registry = ctx.tools as unknown as ToolsOf030, toolSource = toolSourceOf(ctx, { warn: () => {} })
    registry.inCodeMode.add(key)
    new RoleTools({ roleOf: () => role, assistantMcpServersOf: () => ['market'], agentOf: () => undefined, toolSource, logger: { warn: () => {} } }).sync(agent)
    expect(toolNames(registry, key)).toEqual(['run_code'])
    expect(toolNames(toolSource(), key)!.sort()).toEqual(left)
    // One registry, in a scope that is neither the host's nor the session's.
    expect([...registry.roots.keys()]).toEqual([expect.any(Object)])
    expect(registry.roots.has(key)).toBe(false)
  })

  it('asks a host that refuses once, says so, and goes by the session\'s own registry', async () => {
    const { ctx, agent, key } = await host(ToolsOf030), warned: string[] = []
    Object.defineProperty(ctx.tools, 'setRoot', { value: () => { throw new Error('no more roots') } })
    const toolSource = toolSourceOf(ctx, { warn: (f, ...a) => { warned.push([f, ...a].join(' ')) } })
    const roles = new RoleTools({ roleOf: () => 'router', agentOf: () => undefined, toolSource, logger: { warn: () => {} } })
    roles.sync(agent)
    roles.sync(agent)
    expect(toolNames(ctx.tools, key)).toEqual(['superagent_route', 'read'])
    expect(warned).toEqual([expect.stringContaining('no more roots')])
  })

  it('disposes the probe setRoot effect immediately so the first session is never pinned by Cordis outer stack', async () => {
    let disposed = 0
    class TrackedTools extends ToolsOf030 {
      override setRoot(reg: Parameters<ToolsOf030['setRoot']>[0]) {
        super.setRoot(reg)
        return () => { disposed += 1 }
      }
    }
    const { ctx, agent, key } = await host(TrackedTools as unknown as typeof ToolRuntime)
    const toolSource = toolSourceOf(ctx, { warn: () => {} })
    expect(toolNames(toolSource(agent.ctx), key)).toEqual(expect.arrayContaining(['read', 'bash']))
    expect(disposed).toBe(1)
    expect(toolNames(toolSource(), key)).toEqual(expect.arrayContaining(['read', 'bash']))
  })
})

describe('assistant MCP catalogue visibility', () => {
  async function assistant(declared: () => readonly string[]) {
    const h = await host()
    for (const name of ['mcp__market__action', 'mcp__other__action']) h.ctx.tools.register(tool(name))
    const roles = new RoleTools({ roleOf: () => 'assistant', assistantMcpServersOf: declared, agentOf: () => undefined, logger: { warn: () => {} } })
    return { ...h, roles }
  }

  it('sync keeps explicitly declared server tools visible while hiding undeclared tools', async () => {
    const { ctx, agent, key, roles } = await assistant(() => ['market'])
    // Own-scope answer machinery must not make the inherited-MCP mask fail as a scope-local name.
    agent.ctx.tools.register(tool('structured_result'))
    roles.sync(agent)
    expect(ctx.tools.get('mcp__market__action', key)).toBeDefined()
    expect(ctx.tools.get('mcp__other__action', key)).toBeUndefined()
    expect(ctx.tools.get('bash', key)).toBeUndefined()
    expect(roles.guard('mcp__market__action', agent)).toBeUndefined()
  })

  it('sync hides undeclared servers and restores/revokes visibility as the declaration changes', async () => {
    let declared: readonly string[] = []
    const { ctx, agent, key, roles } = await assistant(() => declared)
    roles.sync(agent)
    expect(ctx.tools.get('mcp__market__action', key)).toBeUndefined()
    expect(ctx.tools.get('mcp__other__action', key)).toBeUndefined()
    declared = ['market']
    roles.sync(agent)
    expect(ctx.tools.get('mcp__market__action', key)).toBeDefined()
    declared = []
    roles.sync(agent)
    expect(ctx.tools.get('mcp__market__action', key)).toBeUndefined()
    expect(roles.guard('mcp__market__action', agent)).toBeDefined()
  })

  it('sync also hides newly registered undeclared tools without a role or settings change', async () => {
    const { ctx, agent, key, roles } = await assistant(() => ['market'])
    roles.sync(agent)
    ctx.tools.register(tool('mcp__late__action'))
    roles.sync(agent)
    expect(ctx.tools.get('mcp__late__action', key)).toBeUndefined()
    expect(ctx.tools.get('mcp__market__action', key)).toBeDefined()
  })
})
